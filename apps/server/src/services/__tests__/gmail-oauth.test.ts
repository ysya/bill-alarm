import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  beginAuthorization, takePendingAuthorization, exchangeCode, refreshAccessToken, redirectUriFor,
  GMAIL_READONLY_SCOPE, _resetPendingAuthorizations,
} from '../email/google-oauth.js'
import { isMailboxAuthError } from '../email/errors.js'

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const client = { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'secret' }

beforeEach(() => {
  fetchMock.mockReset()
  _resetPendingAuthorizations()
})

function start(userId = 'u1', now?: number) {
  const url = new URL(beginAuthorization({ userId, client, ownClient: true, redirectUri: 'https://bills.example/api/email/oauth/callback', now }))
  return { url, state: url.searchParams.get('state')! }
}

describe('beginAuthorization', () => {
  it('asks only for read-only Gmail, offline access, and uses PKCE S256', () => {
    const { url, state } = start()
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(url.searchParams.get('scope')).toBe(GMAIL_READONLY_SCOPE)
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    const pending = takePendingAuthorization(state, 'u1')!
    expect(url.searchParams.get('code_challenge'))
      .toBe(createHash('sha256').update(pending.codeVerifier).digest('base64url'))
  })

  it('a state is single-use, bound to the user who started it, and expires', () => {
    const a = start('u1')
    expect(takePendingAuthorization(a.state, 'u2')).toBeNull() // someone else's callback
    expect(takePendingAuthorization(a.state, 'u1')).toBeNull() // and it is now consumed

    const b = start('u1')
    expect(takePendingAuthorization(b.state, 'u1')).not.toBeNull()
    expect(takePendingAuthorization(b.state, 'u1')).toBeNull()

    const c = start('u1', 0)
    expect(takePendingAuthorization(c.state, 'u1', 11 * 60 * 1000)).toBeNull()
    expect(takePendingAuthorization('forged', 'u1')).toBeNull()
  })
})

describe('exchangeCode', () => {
  it('returns tokens and sends the PKCE verifier', async () => {
    const { state } = start()
    const pending = takePendingAuthorization(state, 'u1')!
    fetchMock.mockResolvedValueOnce(json({ access_token: 'at', refresh_token: 'rt', expires_in: 3599, scope: GMAIL_READONLY_SCOPE }))
    expect(await exchangeCode(pending, 'code')).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresIn: 3599 })
    const sent = new URLSearchParams(fetchMock.mock.calls[0][1].body)
    expect(sent.get('code_verifier')).toBe(pending.codeVerifier)
    expect(sent.get('redirect_uri')).toBe('https://bills.example/api/email/oauth/callback')
  })

  it('rejects a grant where the user unticked the Gmail permission', async () => {
    const { state } = start()
    fetchMock.mockResolvedValueOnce(json({ access_token: 'at', refresh_token: 'rt', scope: 'openid' }))
    await expect(exchangeCode(takePendingAuthorization(state, 'u1')!, 'code')).rejects.toThrow(/讀取 Gmail/)
  })

  it('rejects a grant without a refresh token (scans need offline access)', async () => {
    const { state } = start()
    fetchMock.mockResolvedValueOnce(json({ access_token: 'at', scope: GMAIL_READONLY_SCOPE }))
    await expect(exchangeCode(takePendingAuthorization(state, 'u1')!, 'code')).rejects.toThrow(/refresh token/)
  })
})

describe('refreshAccessToken', () => {
  it('a revoked or expired grant is an auth failure (alerts immediately, no retry helps)', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400))
    const err = await refreshAccessToken(client, 'rt').catch(e => e)
    expect(isMailboxAuthError(err)).toBe(true)
    expect(err.message).toContain('invalid_grant')
  })

  it('a Google outage is not an auth failure', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'internal_failure' }, 503))
    const err = await refreshAccessToken(client, 'rt').catch(e => e)
    expect(isMailboxAuthError(err)).toBe(false)
  })
})

describe('redirectUriFor', () => {
  it('prefers APP_BASE_URL, keeping any sub-path', () => {
    expect(redirectUriFor('https://home.example/bills/', 'http://internal:3000/api/email/oauth/start'))
      .toBe('https://home.example/bills/api/email/oauth/callback')
  })
  it('falls back to the request origin, honouring X-Forwarded-Proto', () => {
    expect(redirectUriFor(null, 'http://bills.example/api/email/oauth/start', 'https'))
      .toBe('https://bills.example/api/email/oauth/callback')
  })
})
