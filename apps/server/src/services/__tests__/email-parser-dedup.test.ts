import fs from 'node:fs'
import AdmZip from 'adm-zip'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { addDaysYMD, todayYMD, deriveBillingPeriod } from '@bill-alarm/shared/date'
import type { EmailMessage, EmailSession } from '../email/types.js'
import { setupTestDb } from './helpers/test-db.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bill-alarm-mail-parts-'))
const previous = process.env.DATA_DIR
process.env.DATA_DIR = dir
setupTestDb()
process.env.LOG_LEVEL = 'silent'
afterAll(() => {
  fs.rmSync(dir, { force: true, recursive: true })
  if (previous === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previous
})

const { sessions, extract } = vi.hoisted(() => ({
  sessions: new Map<string, EmailSession>(),
  extract: vi.fn(async (bytes: Buffer) => bytes.toString()),
}))
vi.mock('../email/index.js', () => ({
  getEmailProviderFor: ({ id }: { id: string }) => ({ withSession: (fn: (session: EmailSession) => unknown) => fn(sessions.get(id)!) }),
}))
vi.mock('../pdf-parser.js', async importOriginal => ({
  ...await importOriginal<typeof import('../pdf-parser.js')>(), extractPdfText: extract,
}))

const { default: prisma } = await import('@/prisma.js')
const { scanAndProcessEmails } = await import('../email-parser.js')
const { matchesBankEmail, readStatementBody } = await import('../email/statement-body.js')
const from = 'cards@bank.example'
const subject = '信用卡電子帳單'
const dueDate = addDaysYMD(todayYMD(), 15)
const period = deriveBillingPeriod(dueDate)
const template = JSON.stringify({
  amount: { keyword: '本期應繳金額', type: 'amount', nth: 1 },
  dueDate: { keyword: '繳款截止日', type: 'adDate', nth: 1 },
})
const pdfStatement = (amount: number, due = dueDate) => `本期應繳金額 ${amount}\n繳款截止日 ${due.replaceAll('-', '/')}`
function message(id: string, attachments: string[] = [], fields: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id, from, fromAddress: from, subject, date: new Date(), text: '', html: '', snippet: '',
    attachments: attachments.map((text, i) => ({ data: Buffer.from(text), filename: `${i}.PDF`, contentType: 'application/octet-stream' })),
    ...fields,
  }
}

async function mailbox(username: string, messages: EmailMessage[]) {
  const user = await prisma.user.create({ data: { username, passwordHash: 'x:y' } })
  const bank = await prisma.bank.create({
    data: { userId: user.id, name: username, emailSenderPattern: from, emailSubjectPattern: subject, parserConfig: template },
  })
  const fetch = vi.fn(async (ref: { id: string }) => messages.find(m => m.id === ref.id) ?? null)
  sessions.set(user.id, {
    mailboxKey: 'folder', search: async () => messages.map(({ id }) => ({ id })), fetch,
  })
  const scan = () => scanAndProcessEmails(user)
  const pending = () => prisma.billImport.findMany({ where: { bankId: bank.id, status: 'pending' }, orderBy: { createdAt: 'asc' } })
  return { user, bank, scan, pending, fetch }
}

describe('statement acquisition', () => {
  it('reviews labeled text and HTML and statement links, skipping promotional mail and display-name matches', async () => {
    const amount = 1870
    const url = 'https://example.test/private?token=secret'
    const mails = [
      message('1', [], { html: '<table><tr><td>本期應繳總金額</td><td>NT$1,870</td></tr></table>', text: '請使用 HTML 閱讀' }),
      message('2', [], { html: `<p><a href="${url}">查看本期電子帳單</a></p>` }),
      message('3', [], { text: `活動截止日 2026/11/30，刷卡最高回饋 1000 元。詳情 ${url}` }),
      message('4', [], { from: `"${from}" <other@example.test>`, fromAddress: 'other@example.test', text: pdfStatement(290) }),
      message('5', [], { subject: '消費通知', text: pdfStatement(290) }),
    ]
    const { scan, pending } = await mailbox('body-owner', mails)
    expect(await scan()).toMatchObject({ reviewCount: 2, newBills: [], errors: [] })
    const rows = await pending()
    expect(rows.map(row => row.kind)).toEqual(['body', 'link'])
    expect(JSON.parse(rows[0].parsed!)).toEqual({ amount })
    expect(JSON.stringify(rows)).not.toContain('token=secret')
    expect(await scan()).toMatchObject({ reviewCount: 0, newBills: [], errors: [] })
    expect(await pending()).toHaveLength(2)
  })

  it('extracts only labeled payable amounts and real dates, including credits and zero minimum', () => {
    const email = message('7', [], {
      subject: '115年11月信用卡電子帳單',
      text: '活動截止日 2026/11/23\n上期應繳金額：10,000\n本期應繳總額：NT$-500\n最低應繳金額：0\n繳費期限：115年12月08日',
    })
    expect(readStatementBody(email)).toEqual({ kind: 'body', parsed: {
      amount: -500, minimumPayment: 0, dueDate: '2026-12-08', billingPeriod: '2026-11',
    } })
    expect(readStatementBody(message('7', [], { text: '繳款截止日：115/02/31\n活動回饋 NT$8,000' }))).toBeNull()
    expect(readStatementBody(message('8', [], { text: '請至以下連結查看本期帳單\nhttps://test.example/card' }))?.kind).toBe('link')
    expect(matchesBankEmail({ ...email, fromAddress: 'me@sub.bank.example' }, { emailSenderPattern: 'bank.example', emailSubjectPattern: subject })).toBe(true)
    expect(matchesBankEmail({ ...email, fromAddress: 'cards@bank.example.attacker.test' }, { emailSenderPattern: from, emailSubjectPattern: subject })).toBe(false)
  })

  it('processes later attachments and other periods, preserves per-PDF bytes and recognizes previously unseen UIDs', async () => {
    const a = pdfStatement(3600)
    const b = pdfStatement(3800, addDaysYMD(dueDate, 35))
    const mails = [message('gmail-all:7', ['優惠活動說明', a, a, b])]
    const { scan, bank } = await mailbox('multi-period', mails)
    await prisma.bill.create({ data: { bankId: bank.id, sourceEmailId: '7', billingPeriod: '2023-01', dueDate: '2023-02-08', amount: 40 } })
    const first = await scan()
    expect(first.errors).toEqual([])
    expect(first.newBills.map(({ bill }) => fs.readFileSync(path.join(dir, bill.pdfPath!), 'utf8'))).toEqual([a, b])
    const [original] = first.newBills
    await prisma.bill.update({ where: { id: original.bill.id }, data: { amount: 3100 } })
    mails.push(message('gmail-all:22', [a]))
    expect(await scan()).toMatchObject({ reviewCount: 0, newBills: [], errors: [] })
    const other = await mailbox('other-owner', [message('gmail-all:7', [a])])
    expect((await other.scan()).newBills).toHaveLength(1)
  })

  it('routes corrections to review, including conflicting statements delivered before an original exists', async () => {
    const mails = [message('21', [pdfStatement(1800), pdfStatement(2200)])]
    const { scan, pending, bank } = await mailbox('conflicts', mails)
    expect(await scan()).toMatchObject({ reviewCount: 2, newBills: [], errors: [] })
    expect((await pending()).map(row => row.kind)).toEqual(['pdf', 'pdf'])
    expect(await scan()).toMatchObject({ reviewCount: 0, newBills: [] })
    const original = await prisma.bill.create({ data: { bankId: bank.id, amount: 1750, billingPeriod: period, dueDate, status: 'paid' } })
    mails.push(message('22', [pdfStatement(1810)]))
    expect(await scan()).toMatchObject({ reviewCount: 1, newBills: [], errors: [] })
    expect(await pending()).toContainEqual(expect.objectContaining({ kind: 'revision' }))
    expect(await prisma.bill.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({ status: 'paid', amount: 1750 })
  })

  it('stages unusually large new amounts for review while filing unrelated valid statements', async () => {
    const { scan, pending } = await mailbox('unusual-amount', [message('10', [
      pdfStatement(850000), pdfStatement(800, addDaysYMD(dueDate, 35)),
    ])])
    const result = await scan()
    expect(result.newBills.map(({ bill }) => bill.amount)).toEqual([800])
    expect(result.reviewCount).toBe(1)
    expect(result.errors).toMatchObject([{ stage: 'sanity_check' }])
    expect((await pending())[0]).toMatchObject({ warning: '金額超出合理範圍', kind: 'pdf' })
    expect(await scan()).toMatchObject({ errors: [], newBills: [], reviewCount: 0 })
  })

  it('discovers PDFs inside ZIPs with mixed-case filenames and keeps the configured fallback for a sole unlabeled PDF', async () => {
    const zip = new AdmZip()
    zip.addFile('benefits.PDF', Buffer.from('會員手冊'))
    zip.addFile('statement.PDF', Buffer.from(pdfStatement(3800)))
    const archive = { filename: 'bank.ZIP', contentType: 'application/octet-stream', data: zip.toBuffer() }
    const calls = vi.spyOn(await import('../bill-parser.js'), 'parseBill')
    try {
      const { scan } = await mailbox('zip-owner', [
        message('4', [], { attachments: [archive] }), message('5', ['another-language statement without recognizable labels']),
      ])
      expect((await scan()).newBills.map(({ bill }) => bill.amount)).toEqual([3800])
      expect(calls).toHaveBeenCalledWith('會員手冊', expect.anything(), { allowLlm: false })
      expect(calls).toHaveBeenCalledWith('another-language statement without recognizable labels', expect.anything(), { allowLlm: true })
    } finally {
      calls.mockRestore()
    }
  })

  it('reports an unreadable ZIP and keeps the other attachments and future retry available', async () => {
    const mail = message('81', [pdfStatement(810)])
    mail.attachments.push({ filename: 'broken.zip', contentType: 'application/zip', data: Buffer.from('invalid archive') })
    const { scan, fetch } = await mailbox('zip-retry-owner', [mail])
    const first = await scan()
    expect(first.newBills).toHaveLength(1)
    expect(first.errors).toMatchObject([{ stage: 'pdf_extract', msgId: '81' }])
    const repeated = await scan()
    expect(repeated.newBills).toHaveLength(0)
    expect(repeated.errors).toMatchObject([{ stage: 'pdf_extract' }])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('recognizes the unchanged legacy attachment after an edit and discovers a second statement sharing its UID', async () => {
    const oldBytes = pdfStatement(4500)
    const next = pdfStatement(5100, addDaysYMD(dueDate, 35))
    const mails = [message('gmail-all:120', [oldBytes, next])]
    const { scan, bank, fetch, user, pending } = await mailbox('legacy-owner', mails)
    const filename = `${bank.id}_gmail-all120.pdf`
    fs.mkdirSync(path.join(dir, 'pdfs'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'pdfs', filename), oldBytes)
    await prisma.bill.create({ data: { bankId: bank.id, amount: 4100, billingPeriod: period, dueDate, pdfPath: `pdfs/${filename}`, sourceEmailId: mails[0].id } })
    expect((await scan()).newBills.map(({ bill }) => bill.amount)).toEqual([5100])
    expect(await pending()).toHaveLength(0)
    expect(await scan()).toMatchObject({ errors: [], newBills: [], reviewCount: 0 })
    expect(fetch).toHaveBeenCalledTimes(1)
    // A new UIDVALIDITY may reuse this exact UID for a completely different email.
    mails[0] = message('gmail-all:120', [pdfStatement(6000)])
    sessions.set(user.id, { ...sessions.get(user.id)!, mailboxKey: 'new-uidvalidity' })
    expect(await scan()).toMatchObject({ reviewCount: 1 })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('retries failed attachments independently after successfully filing another attachment from the same email', async () => {
    const first = pdfStatement(4200)
    const second = pdfStatement(5300, addDaysYMD(dueDate, 35))
    const email = message('33', [first, second])
    const { user, bank, scan } = await mailbox('partial-retry', [email])
    extract.mockImplementationOnce(async bytes => bytes.toString()).mockRejectedValueOnce(new Error('PDF 密碼錯誤'))
    const partial = await scan()
    expect(partial.newBills).toHaveLength(1)
    expect(partial.errors).toMatchObject([{ stage: 'pdf_password', msgId: '33' }])
    extract.mockClear()
    const retry = await scanAndProcessEmails(user, undefined, { bankId: bank.id, msgId: email.id, mailboxKey: 'folder' })
    expect(retry.errors).toEqual([])
    expect(retry.newBills.map(({ bill }) => bill.amount)).toEqual([5300])
    expect(extract).toHaveBeenCalledTimes(1)
  })
})
