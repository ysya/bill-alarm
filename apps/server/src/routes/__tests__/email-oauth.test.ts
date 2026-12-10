import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setupTestDb } from '../../services/__tests__/helpers/test-db.js'

setupTestDb()
process.env.LOG_LEVEL = 'silent'

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const { default: app } = await import('@/index.js')
const { default: prisma } = await import('@/prisma.js')
const { hashPassword } = await import('@/services/auth.js')
const { decryptSecret } = await import('@/services/secrets.js')
const { listScannableUsers } = await import('@/services/scheduler.js')
const { retryTargetFor } = await import('@/services/email-parser.js')
const { GMAIL_READONLY_SCOPE } = await import('@/services/email/google-oauth.js')

const cookieOf = (res: Response) => res.headers.get('set-cookie')?.split(';')[0] ?? ''
const boss = cookieOf(await app.request('/api/auth/setup', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'boss', password: 'admin-password' }),
}))
await prisma.user.create({ data: { username: 'kid', passwordHash: await hashPassword('member-password'), role: 'member' } })
const kid = cookieOf(await app.request('/api/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'kid', password: 'member-password' }),
}))

const call = (cookie: string, path: string, init: { method?: string; body?: unknown } = {}) => app.request(path, {
  method: init.method ?? 'GET',
  headers: { Cookie: cookie, 'Content-Type': 'application/json' },
  ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
})

function googleAnswers(opts: { refresh?: string; email?: string } = {}) {
  fetchMock.mockImplementation(async (input: string) => {
    if (input.startsWith('https://oauth2.googleapis.com/token')) {
      return json({ access_token: 'at', refresh_token: opts.refresh ?? 'rt-1', expires_in: 3600, scope: GMAIL_READONLY_SCOPE })
    }
    if (input.endsWith('/users/me/profile')) return json({ emailAddress: opts.email ?? 'boss@gmail.com' })
    if (input.startsWith('https://oauth2.googleapis.com/revoke')) return json({})
    return json({}, 500)
  })
}

async function startAs(cookie: string, body: unknown = { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret' }) {
  const res = await call(cookie, '/api/email/oauth/start', { method: 'POST', body })
  return { res, url: res.status === 200 ? new URL((await res.json()).authUrl) : null }
}

const bossRow = () => prisma.user.findUniqueOrThrow({ where: { username: 'boss' } })

beforeEach(async () => {
  fetchMock.mockReset()
  await prisma.user.updateMany({ data: {
    mailboxProvider: 'imap', googleEmail: null, googleClientId: null, googleClientSecret: null, googleRefreshToken: null,
    imapUser: null, imapPassword: null,
  } })
})
afterEach(() => vi.unstubAllEnvs())

describe('Google OAuth linking', () => {
  it('start needs a client: both fields, a stored one, or the server default', async () => {
    expect((await startAs(boss, {})).res.status).toBe(400)
    expect((await startAs(boss, { clientId: 'only-id' })).res.status).toBe(400)

    vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'default-id')
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'default-secret')
    vi.stubEnv('APP_BASE_URL', 'https://bills.example')
    const { url } = await startAs(boss, {})
    expect(url!.searchParams.get('client_id')).toBe('default-id')
    expect(url!.searchParams.get('redirect_uri')).toBe('https://bills.example/api/email/oauth/callback')
  })

  it('callback stores an encrypted grant, activates it, and redirects to settings', async () => {
    vi.stubEnv('ENCRYPTION_KEY', 'test-key')
    googleAnswers()
    const { url } = await startAs(boss)
    const res = await call(boss, `/api/email/oauth/callback?state=${url!.searchParams.get('state')}&code=abc`)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/settings?mailbox=google-connected#data-source')

    const row = await bossRow()
    expect(row.mailboxProvider).toBe('gmail-oauth')
    expect(row.googleEmail).toBe('boss@gmail.com')
    expect(row.googleRefreshToken).toMatch(/^enc:v1:/)
    expect(decryptSecret(row.googleRefreshToken!)).toBe('rt-1')
    expect(decryptSecret(row.googleClientSecret!)).toBe('GOCSPX-secret')

    expect((await listScannableUsers()).map(u => u.username)).toContain('boss')
    const status = await (await call(boss, '/api/email/status')).json()
    expect(status).toMatchObject({ provider: 'gmail-oauth', hasCredentials: true, imapConfigured: false, google: { email: 'boss@gmail.com', linked: true, ownClient: true } })
    expect(JSON.stringify(status)).not.toContain('GOCSPX')
    expect((await (await call(boss, '/api/onboarding-status')).json()).emailConfigured).toBe(true)
  })

  it("a state can't be replayed or used by another member", async () => {
    googleAnswers()
    const { url } = await startAs(boss)
    const state = url!.searchParams.get('state')
    const stolen = await call(kid, `/api/email/oauth/callback?state=${state}&code=abc`)
    expect(stolen.headers.get('location')).toContain('mailbox_error=')
    expect((await prisma.user.findUniqueOrThrow({ where: { username: 'kid' } })).googleRefreshToken).toBeNull()
    // consumed by the failed attempt, so the owner must restart too
    const replay = await call(boss, `/api/email/oauth/callback?state=${state}&code=abc`)
    expect(replay.headers.get('location')).toContain('mailbox_error=')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('denied consent returns to settings with a message and changes nothing', async () => {
    const { url } = await startAs(boss)
    const res = await call(boss, `/api/email/oauth/callback?state=${url!.searchParams.get('state')}&error=access_denied`)
    const location = new URL(res.headers.get('location')!, 'http://x')
    expect(location.searchParams.get('mailbox_error')).toBe('已取消 Google 授權')
    expect((await bossRow()).mailboxProvider).toBe('imap')
  })

  it('both connections can be kept; switching and unlinking work', async () => {
    googleAnswers()
    await prisma.user.update({ where: { username: 'boss' }, data: { imapUser: 'boss@gmail.com', imapPassword: 'app-pw' } })
    const { url } = await startAs(boss)
    await call(boss, `/api/email/oauth/callback?state=${url!.searchParams.get('state')}&code=abc`)

    expect((await call(boss, '/api/email/provider', { method: 'POST', body: { provider: 'imap' } })).status).toBe(200)
    expect((await bossRow()).mailboxProvider).toBe('imap')
    expect((await bossRow()).googleRefreshToken).not.toBeNull()
    expect((await call(boss, '/api/email/provider', { method: 'POST', body: { provider: 'gmail-oauth' } })).status).toBe(200)

    const del = await call(boss, '/api/email/oauth', { method: 'DELETE' })
    expect(del.status).toBe(200)
    const row = await bossRow()
    expect(row.mailboxProvider).toBe('imap')
    expect(row.googleRefreshToken).toBeNull()
    expect(fetchMock.mock.calls.some(c => String(c[0]).startsWith('https://oauth2.googleapis.com/revoke'))).toBe(true)
    // switching to an unlinked provider is refused
    expect((await call(boss, '/api/email/provider', { method: 'POST', body: { provider: 'gmail-oauth' } })).status).toBe(400)
  })

  it('saving IMAP credentials makes IMAP active again', async () => {
    googleAnswers()
    const { url } = await startAs(boss)
    await call(boss, `/api/email/oauth/callback?state=${url!.searchParams.get('state')}&code=abc`)
    vi.stubEnv('IMAP_ALLOW_PRIVATE_HOSTS', 'true') // no DNS in tests
    await call(boss, '/api/email/save', { method: 'POST', body: { host: 'imap.gmail.com', port: 993, user: 'boss@gmail.com', password: 'pw' } })
    expect((await bossRow()).mailboxProvider).toBe('imap')
  })
})

describe('retry ids', () => {
  it('accepts Gmail API ids and still rejects junk', () => {
    expect(retryTargetFor({ stage: 'parse_failed', reason: 'x', msgId: 'gmail-api:18c2f0a1b2c3d4e5', mailboxKey: 'k' })).toBeTruthy()
    expect(retryTargetFor({ stage: 'parse_failed', reason: 'x', msgId: 'gmail-api:../x', mailboxKey: 'k' })).toBeUndefined()
  })
})
