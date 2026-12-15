import fs from 'node:fs'
import { createHash } from 'node:crypto'
import AdmZip from 'adm-zip'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { BANK_PRESETS } from '@bill-alarm/shared/constants'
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
  extract: vi.fn(async (bytes: Buffer): Promise<string | null> => bytes.toString()),
}))
vi.mock('../email/index.js', () => ({
  getEmailProviderFor: ({ id }: { id: string }) => ({ withSession: (fn: (session: EmailSession) => unknown) => fn(sessions.get(id)!) }),
}))
vi.mock('../pdf-parser.js', async importOriginal => ({
  ...await importOriginal<typeof import('../pdf-parser.js')>(), extractPdfText: extract,
}))

const { default: prisma } = await import('@/prisma.js')
const { dismissBillImport, listBillImports, pendingImportPdf } = await import('../bill-imports.js')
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

async function mailbox(username: string, messages: EmailMessage[], bankSettings: { code?: string; emailSubjectPattern?: string } = {}) {
  const user = await prisma.user.create({ data: { username, passwordHash: 'x:y' } })
  const bank = await prisma.bank.create({
    data: { userId: user.id, name: username, emailSenderPattern: from, emailSubjectPattern: subject, parserConfig: template, ...bankSettings },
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

  it('matches Chang Hwa card bills but excludes consolidated statements from the same sender', () => {
    const preset = BANK_PRESETS.find(bank => bank.code === 'chb')!
    const filter = { emailSenderPattern: preset.emailSender, emailSubjectPattern: preset.emailSubject }
    const fromAddress = 'service@bill.chb.com.tw'
    const card = message('49', [], { fromAddress, subject: '彰化銀行2026年11月份信用卡帳單(信件編號:0000-0000)' })
    const account = message('50', [], { fromAddress, subject: '彰化銀行2026年11月份綜合對帳單(信件編號:0000-0000)' })
    expect(matchesBankEmail(card, filter)).toBe(true)
    expect(matchesBankEmail(account, filter)).toBe(false)
  })

  it('skips Chang Hwa consolidated account statements before bill parsing and remembers the skip', async () => {
    const text = '彰化銀行 綜合對帳單\n活期存款\n外幣存款\n信託基金'
    const mails = [message('51', [text], { subject: '彰化銀行 2026 年 10 月份綜合對帳單' })]
    const { scan, fetch } = await mailbox('consolidated-account', mails, { code: 'chb', emailSubjectPattern: '綜合對帳單' })
    const parse = vi.spyOn(await import('../bill-parser.js'), 'parseBill')
    try {
      expect(await scan()).toMatchObject({ newBills: [], reviewCount: 0, errors: [] })
      expect(await scan()).toMatchObject({ newBills: [], reviewCount: 0, errors: [] })
      expect(parse).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      parse.mockRestore()
    }
  })

  it('retries only the unresolved PDF when a consolidated statement was already classified', async () => {
    const summary = '綜合對帳單 活期存款'
    const mail = message('57', [summary, pdfStatement(4600)], { subject: '綜合對帳單' })
    const { scan, user } = await mailbox('mixed-consolidated', [mail], { code: 'chb', emailSubjectPattern: '綜合對帳單' })
    extract.mockImplementationOnce(async bytes => bytes.toString()).mockRejectedValueOnce(new Error('PDF 密碼錯誤'))
    expect(await scan()).toMatchObject({ errors: [{ stage: 'pdf_password' }], newBills: [] })
    extract.mockClear()
    expect((await scan()).newBills.map(({ bill }) => bill.amount)).toEqual([4600])
    expect(extract.mock.calls.map(([bytes]) => bytes.toString())).toEqual([pdfStatement(4600)])

    // The same UID in a different mailbox must be classified again.
    sessions.set(user.id, { ...sessions.get(user.id)!, mailboxKey: 'different-mailbox' })
    extract.mockClear()
    expect(await scan()).toMatchObject({ errors: [], newBills: [] })
    expect(extract.mock.calls.map(([bytes]) => bytes.toString())).toContain(summary)
  })

  it('still imports a credit card statement with a consolidated heading', async () => {
    const mails = [message('52', [`彰化銀行 綜合對帳單\n${pdfStatement(4100)}`], { subject: '彰化銀行綜合對帳單' })]
    const { scan } = await mailbox('consolidated-card', mails, { code: 'chb', emailSubjectPattern: '綜合對帳單' })
    const result = await scan()
    expect(result.errors).toEqual([])
    expect(result.newBills.map(({ bill }) => bill.amount)).toEqual([4100])
  })

  it.each([
    ['sinopac', '永豐銀行信用卡繳款聯.pdf'],
    ['taishin', 'TSB_PaymentSlip_123456.pdf'],
  ])('skips the %s payment slip beside a recognized bill', async (code, filename) => {
    const email = message('53', [pdfStatement(4500)])
    const slip = Buffer.from('image-only payment slip')
    email.attachments.unshift({ filename, data: slip, contentType: 'application/pdf' })
    const { scan, fetch } = await mailbox(`${code}-payment-slip`, [email], { code })
    extract.mockImplementationOnce(async bytes => bytes.equals(slip) ? null : bytes.toString())
    const result = await scan()
    expect(result.newBills.map(({ bill }) => bill.amount)).toEqual([4500])
    expect(result.errors).toEqual([])
    expect(await scan()).toMatchObject({ newBills: [], errors: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('applies the same rules to nested ZIP entries and closes slip-only messages', async () => {
    const zip = new AdmZip()
    zip.addFile('docs/TSB_PaymentSlip_123.PDF', Buffer.from(''))
    zip.addFile('docs/card.pdf', Buffer.from(pdfStatement(2100)))
    const mails = [
      message('54', [], { attachments: [{ filename: 'documents.zip', contentType: 'application/zip', data: zip.toBuffer() }] }),
      message('55', [], { attachments: [{ filename: 'TSB_PaymentSlip_456.pdf', contentType: 'application/pdf', data: Buffer.from('') }] }),
    ]
    const { user, fetch, scan } = await mailbox('zipped-slips', mails, { code: 'taishin' })
    const progress = vi.fn()
    const result = await scanAndProcessEmails(user, { onProgress: progress })
    expect(result).toMatchObject({ errors: [], skippedDocuments: 2 })
    expect(result.newBills.map(({ bill }) => bill.amount)).toEqual([2100])
    expect(progress).toHaveBeenCalledWith(1, 2, 'zipped-slips', 'success', '已匯入 1 筆帳單，略過 1 份繳款聯')
    expect(progress).toHaveBeenCalledWith(2, 2, 'zipped-slips', 'skipped', '略過 1 份繳款聯')
    expect(await scan()).toMatchObject({ errors: [], newBills: [], skippedDocuments: 0 })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps an unknown image-only PDF retryable alongside a known payment slip', async () => {
    const mail = message('56', [''])
    mail.attachments.push({ filename: '永豐銀行信用卡繳款聯.pdf', contentType: 'application/pdf', data: Buffer.from('slip') })
    const { scan, fetch } = await mailbox('unknown-image', [mail], { code: 'sinopac' })
    for (const attempt of [1, 2]) {
      expect(await scan()).toMatchObject({ errors: [{ stage: 'pdf_extract' }], newBills: [], skippedDocuments: 1 })
      expect(fetch).toHaveBeenCalledTimes(attempt)
    }
  })

  it('files the statement and queues its unidentified companion PDF exactly once', async () => {
    const unknown = 'Attachment without a document type'
    const files = [pdfStatement(720), unknown, unknown]
    const mails = [message('60', files)]
    const { scan, user, fetch, bank } = await mailbox('unknown-companion', mails)
    const first = await scan()
    expect(first.newBills.map(({ bill }) => bill.amount)).toEqual([720])
    expect(first).toMatchObject({ errors: [], reviewCount: 1 })
    const reviews = await listBillImports(user.id)
    expect(reviews).toHaveLength(1)
    const [item] = reviews
    expect(item).toMatchObject({ kind: 'pdf', parsed: null, hasPdf: true, canEditManual: true, canConfirm: false })
    expect(Buffer.from(await pendingImportPdf(user.id, item.id)).toString()).toBe(unknown)
    expect(await scan()).toMatchObject({ errors: [], reviewCount: 0, newBills: [] })
    expect(fetch).toHaveBeenCalledTimes(1)

    await dismissBillImport(user.id, item.id, item.version)
    mails.push(message('61', files))
    expect(await scan()).toMatchObject({ errors: [], reviewCount: 0, newBills: [] })
    expect(await listBillImports(user.id)).toHaveLength(0)
    expect(await prisma.bill.count({ where: { bankId: bank.id } })).toBe(1)
  })

  it('finishes an unknown-only email and checks new message bodies even if the attachment was dismissed', async () => {
    const unknown = 'Unlabeled attachment'
    const mails = [message('62', [unknown])]
    const { scan, user, pending, fetch } = await mailbox('unknown-with-body', mails)
    expect(await scan()).toMatchObject({ errors: [], reviewCount: 1, newBills: [] })
    const [item] = await pending()
    await dismissBillImport(user.id, item.id, item.version)
    mails.push(message('63', [unknown], { text: '本期應繳總金額：150元' }))
    expect(await scan()).toMatchObject({ errors: [], reviewCount: 1, newBills: [] })
    expect((await pending()).map(row => row.kind)).toEqual(['body'])
    expect(await scan()).toMatchObject({ errors: [], reviewCount: 0, newBills: [] })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('recovers a companion PDF missed by a previous scanner without filing the statement again', async () => {
    const statement = pdfStatement(820)
    const mail = message('64', [statement, 'Unidentified second document'])
    const { scan, bank, fetch } = await mailbox('legacy-completion', [mail])
    const bill = await prisma.bill.create({ data: { bankId: bank.id, sourceEmailId: mail.id, billingPeriod: period, dueDate, amount: 820 } })
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    const base = { bankId: bank.id, sourceEmailId: mail.id, status: 'confirmed' }
    await prisma.billImport.createMany({ data: [
      { ...base, sourceKey: 'complete-' + hash(JSON.stringify(['folder', mail.id])), kind: 'scan_receipt' },
      { ...base, sourceKey: 'pdf:' + hash(statement), kind: 'pdf', billId: bill.id },
    ] })
    expect(await scan()).toMatchObject({ errors: [], newBills: [], reviewCount: 1 })
    expect(await scan()).toMatchObject({ errors: [], newBills: [], reviewCount: 0 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('retries a parser service failure before offering an unidentified PDF for review', async () => {
    const { scan, pending, fetch } = await mailbox('parser-service-retry', [message('65', ['Unidentified attachment'])])
    const llm = await import('../llm-parser.js')
    const provider = vi.spyOn(llm, 'getLlmProvider').mockResolvedValueOnce(llm.LlmProvider.Ollama)
    const parse = vi.spyOn(llm, 'parseBillWithLLM').mockRejectedValueOnce(new Error('Connection timed out'))
    try {
      expect(await scan()).toMatchObject({ errors: [{ stage: 'parse_failed' }], reviewCount: 0 })
      expect(await pending()).toHaveLength(0)
      expect(await scan()).toMatchObject({ errors: [], reviewCount: 1 })
      expect(await scan()).toMatchObject({ errors: [], reviewCount: 0 })
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      provider.mockRestore()
      parse.mockRestore()
    }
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
    const { scan, pending, fetch } = await mailbox('unusual-amount', [message('10', [
      pdfStatement(850000), pdfStatement(800, addDaysYMD(dueDate, 35)),
    ])])
    const result = await scan()
    expect(result.newBills.map(({ bill }) => bill.amount)).toEqual([800])
    expect(result.reviewCount).toBe(1)
    expect(result.errors).toMatchObject([{ stage: 'sanity_check' }])
    expect((await pending())[0]).toMatchObject({ warning: '金額超出合理範圍', kind: 'pdf' })
    expect(await scan()).toMatchObject({ errors: [], newBills: [], reviewCount: 0 })
    expect(fetch).toHaveBeenCalledTimes(1)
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
