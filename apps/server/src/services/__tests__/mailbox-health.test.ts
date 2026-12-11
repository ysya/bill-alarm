import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setupTestDb } from './helpers/test-db.js'

setupTestDb()
process.env.LOG_LEVEL = 'silent'

// A provider whose session can be told to fail the way imapflow does.
let failWith: Error | null = null
const fakeSession = { search: vi.fn(async () => []), fetch: vi.fn(async () => null) }
const fakeProvider = {
  name: 'gmail-imap',
  verify: vi.fn(async () => ({ ok: true })),
  withSession: vi.fn(async (fn: (s: typeof fakeSession) => unknown) => {
    if (failWith) throw failWith
    return fn(fakeSession)
  }),
  fetchOne: vi.fn(async () => null),
}
vi.mock('@/services/email/index.js', () => ({ getEmailProviderFor: () => fakeProvider }))

const sent: string[] = []
vi.mock('@/services/telegram.js', () => ({
  sendMailboxFailureAlert: vi.fn(async (_userId: string, opts: { reason: string }) => { sent.push(`alert:${opts.reason}`); return { ok: true } }),
  sendMailboxRecovered: vi.fn(async () => { sent.push('recovered'); return { ok: true } }),
}))

const { default: prisma } = await import('@/prisma.js')
const { runScanWithLog } = await import('../email-parser.js')
const { recordMailboxCheck, TRANSIENT_ALERT_AFTER_MS } = await import('../mailbox-health.js')
const { sendMailboxFailureAlert } = await import('../telegram.js')

function imapAuthError(): Error {
  // Shape imapflow throws for a rejected LOGIN.
  return Object.assign(new Error('Command failed'), { authenticationFailed: true, response: 'Invalid credentials (Failure)' })
}

async function seedUser() {
  const user = await prisma.user.create({
    data: { username: `u${Math.random()}`, passwordHash: 'x:y', role: 'member', imapUser: 'me@gmail.com', imapPassword: 'pw', telegramChatId: '1' },
  })
  await prisma.bank.create({ data: { name: 'b', emailSenderPattern: 'x@x', emailSubjectPattern: 's', userId: user.id } })
  return user
}

beforeEach(async () => {
  failWith = null
  sent.length = 0
  vi.mocked(sendMailboxFailureAlert).mockClear()
  await prisma.scanLog.deleteMany()
  await prisma.bank.deleteMany()
  await prisma.user.deleteMany()
})

describe('mailbox health from scans', () => {
  it('a rejected login on a scheduled scan alerts once, explains the App Password cause, and marks the dashboard state', async () => {
    const user = await seedUser()
    failWith = imapAuthError()

    const { result } = await runScanWithLog('cron', user)
    expect(result.mailbox).toMatchObject({ ok: false, auth: true })
    expect(result.errors[0].reason).toContain('Invalid credentials')
    expect(result.errors[0].reason).toContain('App Password')
    expect(result.errors[0].reason).not.toContain('Command failed')

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
    expect(row.mailboxFailingSince).not.toBeNull()
    expect(row.mailboxAuthFailed).toBe(true)
    expect(row.mailboxAlertedAt).not.toBeNull()
    expect(sent).toHaveLength(1)

    // Same episode: no second alert.
    await runScanWithLog('cron', user)
    expect(sent).toHaveLength(1)
  })

  it('a manual scan records the failure but never sends Telegram (the user is looking at the result)', async () => {
    const user = await seedUser()
    failWith = imapAuthError()
    await runScanWithLog('manual', user)
    expect(sent).toHaveLength(0)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).mailboxFailingSince).not.toBeNull()
  })

  it('recovery clears the state, records lastOkAt and sends a recovery note only after an alert', async () => {
    const user = await seedUser()
    failWith = imapAuthError()
    await runScanWithLog('cron', user)
    failWith = null
    const { result } = await runScanWithLog('cron', user)
    expect(result.mailbox).toEqual({ ok: true })
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
    expect(row.mailboxFailingSince).toBeNull()
    expect(row.mailboxAlertedAt).toBeNull()
    expect(row.mailboxLastOkAt).not.toBeNull()
    expect(sent).toEqual([expect.stringContaining('alert:'), 'recovered'])

    // Healthy → healthy sends nothing.
    await runScanWithLog('cron', user)
    expect(sent).toHaveLength(2)
  })

  it('non-auth failures alert only once they have persisted past the threshold', async () => {
    const user = await seedUser()
    const t0 = new Date('2026-12-01T00:00:00Z')
    const failure = { ok: false as const, auth: false, reason: '信箱連線失敗：ETIMEDOUT' }
    await recordMailboxCheck(user.id, failure, { scheduled: true, now: t0 })
    await recordMailboxCheck(user.id, failure, { scheduled: true, now: new Date(t0.getTime() + TRANSIENT_ALERT_AFTER_MS - 1) })
    expect(sent).toHaveLength(0)
    await recordMailboxCheck(user.id, failure, { scheduled: true, now: new Date(t0.getTime() + TRANSIENT_ALERT_AFTER_MS) })
    expect(sent).toHaveLength(1)
    // failingSince keeps the start of the episode
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).mailboxFailingSince).toEqual(t0)
  })

  it('an undelivered alert is retried on the next scheduled failure', async () => {
    const user = await seedUser()
    vi.mocked(sendMailboxFailureAlert).mockResolvedValueOnce({ ok: false, error: 'telegram down' })
    const failure = { ok: false as const, auth: true, reason: 'x' }
    await recordMailboxCheck(user.id, failure, { scheduled: true })
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).mailboxAlertedAt).toBeNull()
    await recordMailboxCheck(user.id, failure, { scheduled: true })
    expect(sendMailboxFailureAlert).toHaveBeenCalledTimes(2)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).mailboxAlertedAt).not.toBeNull()
  })

  it('a connection error that is not an auth rejection is reported as a connection failure', async () => {
    const user = await seedUser()
    failWith = Object.assign(new Error('getaddrinfo ENOTFOUND imap.gmail.com'), { code: 'ENOTFOUND' })
    const { result } = await runScanWithLog('cron', user)
    expect(result.mailbox).toMatchObject({ ok: false, auth: false })
    expect(result.errors[0].reason).toBe('信箱連線失敗：getaddrinfo ENOTFOUND imap.gmail.com')
    expect(sent).toHaveLength(0) // transient: below threshold
  })
})
