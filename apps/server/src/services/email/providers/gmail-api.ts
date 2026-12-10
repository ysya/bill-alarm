import { createHash } from 'node:crypto'
import { getSetting, KEYS } from '@/services/settings.js'
import { describeMailboxError, MailboxAuthError } from '../errors.js'
import { refreshAccessToken, type OAuthClient } from '../google-oauth.js'
import { parseRawEmail } from '../parse.js'
import { matchesBankEmail } from '../statement-body.js'
import type { EmailMessage, EmailProvider, EmailSession, MessageRef, SearchCriteria, VerifyResult } from '../types.js'

const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const HTTP_TIMEOUT_MS = 30_000
/** Scan IDs carry their provider so they can never collide with IMAP UIDs in dedup/retry. */
export const GMAIL_API_ID_PREFIX = 'gmail-api:'
const GMAIL_ID = /^[0-9a-f]{1,32}$/i
const MAX_SEARCH_RESULTS = 2000

export interface GmailApiConfig {
  client: OAuthClient
  refreshToken: string
  /** Address recorded at connect time; identifies the mailbox for dedup. */
  email: string
}

// Access tokens live ~1h; share them across sessions of the same grant.
const tokenCache = new Map<string, { token: string; expiresAt: number }>()
const cacheKey = (refreshToken: string) => createHash('sha256').update(refreshToken).digest('hex')

/** test-only */
export function _resetGmailTokenCache(): void {
  tokenCache.clear()
}

/** Gmail search can't express "sender contains X"; it matches whole addresses
 *  and domains. Build a loose sender query and let the header pre-filter (and
 *  matchesBankEmail later) apply the exact IMAP-equivalent pairing. */
function senderTerm(pattern: string): string | null {
  const cleaned = pattern.trim().replace(/^@/, '').replace(/["(){}\s]/g, '')
  return cleaned ? `from:${cleaned}` : null
}

export function buildGmailQuery(criteria: SearchCriteria, now: number, extra?: string | null): string {
  const after = Math.floor((now - criteria.sinceDays * 86_400_000) / 1000)
  const senders = [...new Set(criteria.banks.map(b => senderTerm(b.from)).filter((t): t is string => !!t))]
  const parts = [`after:${after}`]
  if (senders.length === 1) parts.push(senders[0])
  else if (senders.length > 1) parts.push(`{${senders.join(' ')}}`)
  if (extra?.trim()) parts.push(extra.trim())
  return parts.join(' ')
}

function headerAddress(from: string): string {
  const angle = /<([^>]+)>/.exec(from)
  return (angle ? angle[1] : from).trim().toLowerCase()
}

/** Per bank, sender AND subject must match — at least as permissive as both
 *  the IMAP SEARCH the other provider sends (FROM/SUBJECT substring) and
 *  matchesBankEmail, which makes the final call on the fetched message. */
export function headersMatch(criteria: SearchCriteria, from: string, subject: string): boolean {
  const fromLc = from.toLowerCase()
  const subjectLc = subject.toLowerCase()
  const asEmail = { fromAddress: headerAddress(from), subject } as Parameters<typeof matchesBankEmail>[0]
  return criteria.banks.some(b => {
    const sender = b.from.trim().toLowerCase()
    const subj = b.subject.trim().toLowerCase()
    if (!sender || !subjectLc.includes(subj)) return false
    return fromLc.includes(sender) || matchesBankEmail(asEmail, { emailSenderPattern: b.from, emailSubjectPattern: b.subject })
  })
}

export class GmailApiProvider implements EmailProvider {
  readonly name = 'gmail-api'

  constructor(private config: GmailApiConfig) {}

  private async accessToken(forceRefresh = false): Promise<string> {
    const key = cacheKey(this.config.refreshToken)
    const cached = tokenCache.get(key)
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.token
    const { accessToken, expiresIn } = await refreshAccessToken(this.config.client, this.config.refreshToken)
    tokenCache.set(key, { token: accessToken, expiresAt: Date.now() + Math.max(0, expiresIn - 60) * 1000 })
    return accessToken
  }

  private async api<T>(path: string, params?: URLSearchParams): Promise<T> {
    const url = `${API}${path}${params ? `?${params}` : ''}`
    let retried = false
    for (;;) {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${await this.accessToken(retried)}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      })
      if (res.ok) return await res.json() as T
      const body = await res.json().catch(() => ({})) as { error?: { message?: string; status?: string; errors?: { reason?: string }[] } }
      const message = body.error?.message ?? res.statusText
      if (res.status === 401 && !retried) { retried = true; continue }
      if (res.status === 401) throw new MailboxAuthError(`Google 拒絕存取權杖（${message}）`)
      const reasons = body.error?.errors?.map(e => e.reason) ?? []
      if (res.status === 403 && reasons.some(r => r === 'insufficientPermissions' || r === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
        throw new MailboxAuthError(`Google 授權缺少讀取 Gmail 的權限（${message}）`)
      }
      if (res.status === 404) throw Object.assign(new Error(message), { notFound: true })
      throw new Error(`Gmail API ${res.status}：${message}`)
    }
  }

  async verify(): Promise<VerifyResult> {
    try {
      const profile = await this.api<{ emailAddress: string }>('/profile')
      return { ok: true, email: profile.emailAddress }
    } catch (e) {
      return { ok: false, error: describeMailboxError(e).reason }
    }
  }

  private mailboxKey(): string {
    return createHash('sha256').update(JSON.stringify(['gmail-api', this.config.email.toLowerCase()])).digest('hex')
  }

  private async listIds(q: string, limit = MAX_SEARCH_RESULTS): Promise<string[]> {
    const ids: string[] = []
    let pageToken: string | undefined
    do {
      const params = new URLSearchParams({ q, maxResults: '500' })
      if (pageToken) params.set('pageToken', pageToken)
      const page = await this.api<{ messages?: { id: string }[]; nextPageToken?: string }>('/messages', params)
      for (const m of page.messages ?? []) ids.push(m.id)
      pageToken = page.nextPageToken
    } while (pageToken && ids.length < limit)
    // messages.list is newest first; IMAP SEARCH returns oldest first. Keep the
    // scan order (and the Parser Lab's "last N") consistent across providers.
    return ids.slice(0, limit).reverse()
  }

  private async headers(id: string): Promise<{ from: string; subject: string }> {
    const params = new URLSearchParams({ format: 'metadata' })
    params.append('metadataHeaders', 'From')
    params.append('metadataHeaders', 'Subject')
    const msg = await this.api<{ payload?: { headers?: { name: string; value: string }[] } }>(`/messages/${id}`, params)
    const get = (name: string) => msg.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? ''
    return { from: get('From'), subject: get('Subject') }
  }

  private async fetchById(refId: string): Promise<EmailMessage | null> {
    if (!refId.startsWith(GMAIL_API_ID_PREFIX)) return null
    const id = refId.slice(GMAIL_API_ID_PREFIX.length)
    if (!GMAIL_ID.test(id)) return null
    try {
      const msg = await this.api<{ raw?: string }>(`/messages/${id}`, new URLSearchParams({ format: 'raw' }))
      if (!msg.raw) return null
      return parseRawEmail(refId, Buffer.from(msg.raw, 'base64url'))
    } catch (e) {
      if ((e as { notFound?: boolean }).notFound) return null
      throw e
    }
  }

  async withSession<T>(fn: (session: EmailSession) => Promise<T>): Promise<T> {
    // Fail fast with the auth error (not deep inside a search) when the grant is dead.
    await this.accessToken()
    const toRefs = (ids: string[]) => ids.map(id => ({ id: `${GMAIL_API_ID_PREFIX}${id}` }))
    const session: EmailSession = {
      mailboxKey: this.mailboxKey(),
      search: async (criteria: SearchCriteria) => {
        const extra = await getSetting(KEYS.SCAN_GMAIL_QUERY_EXTRA)
        const ids = await this.listIds(buildGmailQuery(criteria, Date.now(), extra))
        const matched: string[] = []
        for (const id of ids) {
          const { from, subject } = await this.headers(id)
          if (headersMatch(criteria, from, subject)) matched.push(id)
        }
        return toRefs(matched)
      },
      searchRaw: async (q: string) => toRefs(await this.listIds(q, 500)),
      fetch: (ref: MessageRef) => this.fetchById(ref.id),
    }
    return fn(session)
  }

  async fetchOne(id: string): Promise<EmailMessage | null> {
    return this.fetchById(id)
  }
}
