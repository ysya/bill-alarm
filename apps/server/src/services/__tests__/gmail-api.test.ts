import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setupTestDb } from './helpers/test-db.js'

setupTestDb()
process.env.LOG_LEVEL = 'silent'

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const { GmailApiProvider, buildGmailQuery, headersMatch, _resetGmailTokenCache } = await import('../email/providers/gmail-api.js')
const { isMailboxAuthError } = await import('../email/errors.js')

const config = { client: { clientId: 'cid', clientSecret: 'cs' }, refreshToken: 'rt', email: 'me@gmail.com' }
const criteria = { banks: [{ from: 'estatement@esunbank.com', subject: '信用卡電子帳單' }, { from: '@ctbcbank.com', subject: '中國信託' }], sinceDays: 60 }

const RAW = Buffer.from([
  'From: E.SUN <estatement@esunbank.com>',
  'To: me@gmail.com',
  'Subject: =?UTF-8?B?' + Buffer.from('玉山信用卡電子帳單').toString('base64') + '?=',
  'Date: Tue, 1 Dec 2026 10:00:00 +0800',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'hello',
].join('\r\n')).toString('base64url')

type Route = (url: URL) => Response | undefined
function routeFetch(...routes: Route[]) {
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input)
    if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'at', expires_in: 3600 })
    for (const r of routes) {
      const res = r(url)
      if (res) return res
    }
    return json({ error: { message: `unrouted ${url.pathname}` } }, 500)
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  _resetGmailTokenCache()
})

describe('query building', () => {
  it('uses an epoch "after" (Gmail reads dates as PST midnight) and ORs the senders', () => {
    const now = Date.UTC(2026, 11, 10)
    expect(buildGmailQuery(criteria, now, '-in:chats'))
      .toBe(`after:${now / 1000 - 60 * 86400} {from:estatement@esunbank.com from:ctbcbank.com} -in:chats`)
  })

  it('header pre-filter pairs sender and subject per bank, case-insensitively', () => {
    expect(headersMatch(criteria, 'E.SUN <EStatement@esunbank.com>', '玉山信用卡電子帳單')).toBe(true)
    expect(headersMatch(criteria, 'E.SUN <estatement@esunbank.com>', '中國信託')).toBe(false) // subject of the other bank
    expect(headersMatch(criteria, 'CTBC <ebill@estats.ctbcbank.com>', '中國信託信用卡電子帳單')).toBe(true)
    expect(headersMatch(criteria, 'promo@esunbank.com', '優惠活動')).toBe(false)
  })
})

describe('GmailApiProvider', () => {
  it('search keeps only header matches, oldest first, with provider-scoped ids', async () => {
    routeFetch(
      url => url.pathname.endsWith('/messages') ? json({ messages: [{ id: 'bbb2' }, { id: 'aaa1' }] }) : undefined,
      url => url.pathname.endsWith('/messages/aaa1') ? json({ payload: { headers: [{ name: 'From', value: 'estatement@esunbank.com' }, { name: 'Subject', value: '信用卡電子帳單' }] } }) : undefined,
      url => url.pathname.endsWith('/messages/bbb2') ? json({ payload: { headers: [{ name: 'From', value: 'estatement@esunbank.com' }, { name: 'Subject', value: '刷卡優惠' }] } }) : undefined,
    )
    const provider = new GmailApiProvider(config)
    const refs = await provider.withSession(s => s.search(criteria))
    expect(refs).toEqual([{ id: 'gmail-api:aaa1' }])
    const list = fetchMock.mock.calls.map(c => new URL(c[0])).find(u => u.pathname.endsWith('/messages'))!
    expect(list.searchParams.get('q')).toContain('from:estatement@esunbank.com')
  })

  it('fetch decodes the raw RFC 822 message like the IMAP provider does', async () => {
    routeFetch(url => url.pathname.endsWith('/messages/aaa1') && url.searchParams.get('format') === 'raw' ? json({ raw: RAW }) : undefined)
    const email = await new GmailApiProvider(config).fetchOne('gmail-api:aaa1')
    expect(email).toMatchObject({ id: 'gmail-api:aaa1', subject: '玉山信用卡電子帳單', fromAddress: 'estatement@esunbank.com' })
    expect(email!.text.trim()).toBe('hello')
  })

  it('refuses ids from other providers or with odd characters, and maps 404 to null', async () => {
    routeFetch(url => url.pathname.endsWith('/messages/dead') ? json({ error: { message: 'Not Found' } }, 404) : undefined)
    const p = new GmailApiProvider(config)
    expect(await p.fetchOne('gmail-all:42')).toBeNull()
    expect(await p.fetchOne('gmail-api:../profile')).toBeNull()
    expect(await p.fetchOne('gmail-api:dead')).toBeNull()
  })

  it('a dead grant surfaces as an auth failure before any search', async () => {
    fetchMock.mockResolvedValue(json({ error: 'invalid_grant' }, 400))
    const err = await new GmailApiProvider(config).withSession(async () => 'unreached').catch(e => e)
    expect(isMailboxAuthError(err)).toBe(true)
  })

  it('retries once with a fresh token on 401, then gives up as an auth failure', async () => {
    let calls = 0
    routeFetch(url => url.pathname.endsWith('/profile') ? (++calls === 1 ? json({ error: { message: 'expired' } }, 401) : json({ emailAddress: 'me@gmail.com' })) : undefined)
    expect(await new GmailApiProvider(config).verify()).toEqual({ ok: true, email: 'me@gmail.com' })

    _resetGmailTokenCache()
    routeFetch(url => url.pathname.endsWith('/profile') ? json({ error: { message: 'nope' } }, 401) : undefined)
    const r = await new GmailApiProvider(config).verify()
    expect(r.ok).toBe(false)
    expect(r.error).toContain('信箱拒絕登入')
  })

  it('mailboxKey identifies the Google account, not the token', async () => {
    routeFetch()
    const a = await new GmailApiProvider(config).withSession(async s => s.mailboxKey)
    const b = await new GmailApiProvider({ ...config, refreshToken: 'other' }).withSession(async s => s.mailboxKey)
    const c = await new GmailApiProvider({ ...config, email: 'you@gmail.com' }).withSession(async s => s.mailboxKey)
    expect(a).toBe(b)
    expect(a).not.toBe(c)
  })
})
