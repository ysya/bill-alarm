import { createHash, randomBytes } from 'node:crypto'
import { MailboxAuthError } from './errors.js'

/**
 * Google OAuth 2.0 (authorization-code + PKCE) for read-only Gmail access.
 *
 * Self-hosted, so the person running the server brings the OAuth client:
 * either one per user (Google's "Personal mode" clients only let their
 * creator authorize, but need no verification and their refresh tokens don't
 * expire after 7 days), or a shared default from GOOGLE_OAUTH_CLIENT_ID /
 * GOOGLE_OAUTH_CLIENT_SECRET for a family-wide External client.
 */
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'
export const CALLBACK_PATH = '/api/email/oauth/callback'
const HTTP_TIMEOUT_MS = 20_000

export interface OAuthClient {
  clientId: string
  clientSecret: string
}

export function defaultOAuthClient(): OAuthClient | null {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim()
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/** The redirect URI Google must have on file for the client. Prefer
 *  APP_BASE_URL: behind a TLS-terminating proxy the request URL says http. */
export function redirectUriFor(appBaseUrl: string | null, requestUrl: string, forwardedProto?: string): string {
  const base = appBaseUrl ? URL.parse(appBaseUrl) : null
  if (base && ['http:', 'https:'].includes(base.protocol)) {
    return `${base.origin}${base.pathname.replace(/\/$/, '')}${CALLBACK_PATH}`
  }
  const url = new URL(requestUrl)
  const proto = forwardedProto?.split(',')[0]?.trim()
  if (proto === 'https' || proto === 'http') url.protocol = `${proto}:`
  return `${url.origin}${CALLBACK_PATH}`
}

// --- Pending authorizations (state → who started it) -----------------------

export interface PendingAuth {
  userId: string
  client: OAuthClient
  /** The user supplied this client (store it) vs. the server default (don't). */
  ownClient: boolean
  redirectUri: string
  codeVerifier: string
  expiresAt: number
}

const PENDING_TTL_MS = 10 * 60 * 1000
const MAX_PENDING = 100
const pending = new Map<string, PendingAuth>()

function prunePending(now: number) {
  for (const [state, p] of pending) if (p.expiresAt <= now) pending.delete(state)
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!)
}

const base64url = (buf: Buffer) => buf.toString('base64url')

/** Start an authorization: remember the state server-side and return Google's consent URL. */
export function beginAuthorization(opts: { userId: string; client: OAuthClient; ownClient: boolean; redirectUri: string; loginHint?: string; now?: number }): string {
  const now = opts.now ?? Date.now()
  prunePending(now)
  const state = base64url(randomBytes(32))
  const codeVerifier = base64url(randomBytes(48))
  pending.set(state, {
    userId: opts.userId, client: opts.client, ownClient: opts.ownClient,
    redirectUri: opts.redirectUri, codeVerifier, expiresAt: now + PENDING_TTL_MS,
  })

  const url = new URL(AUTH_ENDPOINT)
  url.search = new URLSearchParams({
    client_id: opts.client.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: GMAIL_READONLY_SCOPE,
    // offline + consent: always get a refresh token, even on re-connect.
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: base64url(createHash('sha256').update(codeVerifier).digest()),
    code_challenge_method: 'S256',
    ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
  }).toString()
  return url.toString()
}

/** Consume a state exactly once. Null when unknown, expired, or started by someone else. */
export function takePendingAuthorization(state: string, userId: string, now = Date.now()): PendingAuth | null {
  const p = pending.get(state)
  if (!p) return null
  pending.delete(state)
  if (p.expiresAt <= now || p.userId !== userId) return null
  return p
}

// --- Token endpoint ---------------------------------------------------------

interface TokenResponse {
  access_token?: string
  expires_in?: number
  refresh_token?: string
  scope?: string
  error?: string
  error_description?: string
}

async function postToken(params: Record<string, string>): Promise<TokenResponse & { status: number }> {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const body = await res.json().catch(() => ({})) as TokenResponse
  return { ...body, status: res.status }
}

function tokenError(body: TokenResponse): string {
  return body.error_description ? `${body.error}: ${body.error_description}` : body.error ?? 'unknown error'
}

export async function exchangeCode(p: PendingAuth, code: string): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const body = await postToken({
    grant_type: 'authorization_code',
    code,
    client_id: p.client.clientId,
    client_secret: p.client.clientSecret,
    redirect_uri: p.redirectUri,
    code_verifier: p.codeVerifier,
  })
  if (!body.access_token) throw new Error(`Google 拒絕授權碼（${tokenError(body)}）`)
  // Google's consent screen lets users untick individual scopes.
  if (!body.scope?.split(' ').includes(GMAIL_READONLY_SCOPE)) {
    throw new Error('授權時沒有勾選「讀取 Gmail」權限，請重新連結並保留該項權限')
  }
  if (!body.refresh_token) throw new Error('Google 沒有回傳 refresh token，請到 Google 帳戶移除此應用程式的存取權後重新連結')
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in ?? 3600 }
}

/** Errors that mean the grant itself is dead and only re-linking can fix it. */
const DEAD_GRANT = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client'])

export async function refreshAccessToken(client: OAuthClient, refreshToken: string): Promise<{ accessToken: string; expiresIn: number }> {
  const body = await postToken({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  })
  if (body.access_token) return { accessToken: body.access_token, expiresIn: body.expires_in ?? 3600 }
  if (body.error && DEAD_GRANT.has(body.error)) {
    throw new MailboxAuthError(`Google 授權已失效（${tokenError(body)}）`)
  }
  throw new Error(`無法更新 Google 存取權杖（HTTP ${body.status}：${tokenError(body)}）`)
}

/** The mailbox address the grant belongs to (gmail.readonly covers users.getProfile). */
export async function fetchGmailAddress(accessToken: string): Promise<string> {
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const body = await res.json().catch(() => ({})) as { emailAddress?: string; error?: { message?: string } }
  if (!res.ok || !body.emailAddress) {
    throw new Error(`無法讀取 Gmail 帳號資訊（${body.error?.message ?? `HTTP ${res.status}`}）。請確認已在 Google Cloud 專案啟用 Gmail API`)
  }
  return body.emailAddress
}

/** Best-effort: tell Google to drop the grant. The local copy is deleted either way. */
export async function revokeToken(token: string): Promise<void> {
  try {
    await fetch(REVOKE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
  } catch { /* ignore */ }
}

/** test-only */
export function _resetPendingAuthorizations(): void {
  pending.clear()
}
