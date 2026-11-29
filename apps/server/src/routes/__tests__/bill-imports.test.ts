import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BillImportDTO } from '@bill-alarm/shared/bill-imports'
import { setupTestDb } from '../../services/__tests__/helpers/test-db.js'

const previousDataDir = process.env.DATA_DIR
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bill-import-'))
process.env.DATA_DIR = dataDir
process.env.LOG_LEVEL = 'silent'
setupTestDb()
vi.mock('@/services/notification.js', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/notification.js')>(), processNewBill: vi.fn().mockResolvedValue(undefined),
}))
const { default: app } = await import('@/index.js')
const { default: db } = await import('@/prisma.js')
const { queueEmailImport, findEmailImport, recordHandledEmailImport, MAX_UPLOAD_BYTES } = await import('@/services/bill-imports.js')
const { processNewBill } = await import('@/services/notification.js')

function post(url: string, body: unknown, cookie = '') {
  return app.request('/api' + url, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

const bossLogin = await post('/auth/setup', { username: 'boss', password: 'fixture-password' })
const boss = bossLogin.headers.get('set-cookie')!.split(';')[0]!
await post('/users', { username: 'kid', password: 'another-password' }, boss)
const kidLogin = await post('/auth/login', { username: 'kid', password: 'another-password' })
const kid = kidLogin.headers.get('set-cookie')!.split(';')[0]!
const owner = await db.user.findUniqueOrThrow({ where: { username: 'boss' } })
const userId = owner.id

const password = 'fixture-pass'
async function makeBank() {
  return db.bank.create({ data: {
    name: 'Statement Fixture', userId, emailSenderPattern: 'fixture', emailSubjectPattern: 'statement',
    pdfPassword: password,
    parserConfig: JSON.stringify({ amount: { keyword: 'total', type: 'amount' }, dueDate: { keyword: 'due', type: 'adDate' } }),
  } })
}

async function makePdf(pass: string, contents = 'BT /F1 14 Tf 25 140 Td (total 1500 due 2027/05/10) Tj ET') {
  const mupdf = await import('mupdf')
  const doc = new mupdf.PDFDocument()
  const font = new mupdf.Font('Helvetica')
  const resource = { Font: { F1: doc.addSimpleFont(font) } }
  doc.insertPage(-1, doc.addPage([0, 0, 480, 200], 0, resource, contents))
  return new Uint8Array(doc.saveToBuffer('encrypt=aes-256,owner-password=' + pass + ',user-password=' + pass).asUint8Array())
}

function upload(bankId: string, bytes: Uint8Array<ArrayBuffer>, cookie: string, fields: Record<string, string> = {}) {
  const form = new FormData()
  form.set('bankId', bankId)
  form.set('file', new File([bytes], '../source.pdf', { type: 'application/pdf' }))
  for (const [key, value] of Object.entries(fields)) form.set(key, value)
  return app.request('/api/bill-imports/upload', { method: 'POST', headers: { Cookie: cookie }, body: form })
}

const list = (cookie: string) => app.request('/api/bill-imports', { headers: { Cookie: cookie } })
const confirm = (row: Pick<BillImportDTO, 'id' | 'version'>, cookie = boss) =>
  post('/bill-imports/' + row.id + '/confirm', { version: row.version }, cookie)
const dismiss = (id: string, cookie = boss) => post('/bill-imports/' + id + '/dismiss', {}, cookie)
const statement = { amount: 1500, dueDate: '2027-05-10', billingPeriod: '2027-04' }
beforeEach(() => vi.clearAllMocks())
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe('owner-reviewed imports', () => {
  it('uses stored rules and passwords, holds the original bytes until confirmation, and replays once', async () => {
    const bank = await makeBank()
    const bytes = await makePdf(password)
    expect((await list('')).status).toBe(401)
    expect((await upload(bank.id, bytes, kid)).status).toBe(404)
    const preview = await upload(bank.id, bytes, boss)
    expect(preview.status).toBe(200)
    const row = await preview.json() as BillImportDTO
    expect(row).toMatchObject({ kind: 'pdf', parsed: statement, existing: null, canConfirm: true, canEditManual: false, parseSource: 'template' })
    expect(await (await upload(bank.id, bytes, boss)).json()).toEqual(row)
    expect(row).not.toHaveProperty('pdf')
    const openPendingPdf = (cookie: string) => app.request('/api/bill-imports/' + row.id + '/pdf', { headers: { Cookie: cookie } })
    expect((await openPendingPdf(kid)).status).toBe(404)
    const pendingPdf = await openPendingPdf(boss)
    expect(pendingPdf.status).toBe(200)
    expect(Buffer.from(await pendingPdf.arrayBuffer())).toEqual(Buffer.from(bytes))
    expect((await post('/bill-imports/' + row.id + '/preview', { ...statement, version: row.version }, boss)).status).toBe(409)
    expect(await db.bill.count({ where: { bankId: bank.id } })).toBe(0)
    expect(await (await list(kid)).json()).toEqual([])
    expect((await confirm(row, kid)).status).toBe(404)
    expect((await dismiss(row.id, kid)).status).toBe(404)
    const [first, replay] = await Promise.all([confirm(row), confirm(row)])
    expect(first.status).toBe(200)
    expect(await replay.json()).toEqual(await first.json())
    expect((await openPendingPdf(boss)).status).toBe(404)
    expect(processNewBill).toHaveBeenCalledTimes(1)
    const bill = await db.bill.findFirstOrThrow({ where: { bankId: bank.id } })
    expect(bill).toMatchObject(statement)
    expect(fs.readFileSync(path.join(dataDir, bill.pdfPath!))).toEqual(Buffer.from(bytes))
    expect((await db.billImport.findUniqueOrThrow({ where: { id: row.id } })).pdf).toBeNull()
    expect((await upload(bank.id, bytes, boss)).status).toBe(200)
    expect(await (await upload(bank.id, bytes, boss)).json()).toMatchObject({ status: 'confirmed', billId: bill.id })
    expect((await dismiss(row.id)).status).toBe(409)
    await db.bill.delete({ where: { id: bill.id } })
    expect(await (await upload(bank.id, bytes, boss)).json()).toMatchObject({ status: 'pending', existing: null })
  })

  it('completes the original link with an uploaded PDF, including a one-time password', async () => {
    const bank = await makeBank()
    const original = await queueEmailImport({ bankId: bank.id, userId, kind: 'link',
      mailboxKey: 'mailbox', sourceEmailId: 'msg-1', partKey: 'body', subject: 'Monthly statement' })
    expect(original.canConfirm).toBe(false)
    const fields = { pendingId: original.id, version: String(original.version) }
    const bytes = await makePdf('one-use')
    expect((await upload(bank.id, bytes, boss, fields)).status).toBe(422)
    expect((await upload(bank.id, bytes, kid, { ...fields, password: 'one-use' })).status).toBe(404)
    const anotherBank = await makeBank()
    expect((await upload(anotherBank.id, bytes, boss, { ...fields, password: 'one-use' })).status).toBe(404)
    const row = await (await upload(bank.id, bytes, boss, { ...fields, password: 'one-use' })).json()
    expect(row).toMatchObject({ id: original.id, version: original.version + 1, canConfirm: true, parsed: statement })
    expect((await confirm(original)).status).toBe(409)
    expect((await post('/bill-imports/' + original.id + '/dismiss', { version: original.version }, boss)).status).toBe(409)
    expect((await upload(bank.id, bytes, boss, { ...fields, password: 'one-use' })).status).toBe(409)
    const { billId } = await (await confirm(row)).json()
    const pdf = await app.request('/api/bills/' + billId + '/pdf', { headers: { Cookie: boss } })
    expect(pdf.status).toBe(200)
    expect(Buffer.from(await pdf.arrayBuffer())).toEqual(Buffer.from(bytes))
    expect((await db.bank.findUniqueOrThrow({ where: { id: bank.id } })).pdfPassword).toBe(password)
    expect((await db.bill.findUniqueOrThrow({ where: { id: billId } })).sourceEmailId).toBe('msg-1')
    expect(await (await upload(bank.id, bytes, boss)).json()).toMatchObject({ status: 'confirmed', billId })
    await db.bill.update({ where: { id: billId }, data: { amount: 1700 } })
    const forwarded = await queueEmailImport({ bankId: bank.id, userId, kind: 'link',
      mailboxKey: 'mailbox', sourceEmailId: 'msg-2', partKey: 'body' })
    const resolved = await upload(bank.id, bytes, boss, { pendingId: forwarded.id, version: String(forwarded.version) })
    expect(await resolved.json()).toMatchObject({ id: forwarded.id, status: 'confirmed', billId })
    expect((await db.bill.findUniqueOrThrow({ where: { id: billId } })).amount).toBe(1700)
    expect(processNewBill).toHaveBeenCalledTimes(1)
  })

  it('validates manual input and refreshes a conflicting comparison while preserving actual payments and funding', async () => {
    const bank = await makeBank()
    const part = { bankId: bank.id, userId, mailboxKey: 'mailbox', sourceEmailId: 'msg', partKey: 'notice' }
    const row = await queueEmailImport({ ...part, kind: 'body', parsed: { amount: 1234 } })
    const url = '/bill-imports/' + row.id + '/preview'
    expect((await confirm(row)).status).toBe(422)
    expect((await post(url, { ...statement, version: row.version }, kid)).status).toBe(404)
    expect((await post(url, { ...statement, version: 1, pdfPath: '../x' }, boss)).status).toBe(400)
    for (const invalid of [{ amount: 2.5 }, { amount: 2 ** 31 }, { dueDate: '2027-05-00' }, { billingPeriod: '2027-13' }]) {
      expect((await post(url, { ...statement, ...invalid, version: 1 }, boss)).status).toBe(400)
    }
    const manual = await (await post(url, { ...statement, version: row.version, minimumPayment: 0 }, boss)).json()
    expect(manual).toMatchObject({ existing: null, parsed: { minimumPayment: 0 }, parseSource: 'manual' })
    const paidAt = new Date('2027-05-01T00:00:00Z')
    const old = await db.bill.create({ data: { ...statement, bankId: bank.id, amount: 1600, status: 'paid', paidAt,
      paidByAutoDebit: true, transferredAt: paidAt, transferredAmount: 1600, transferredAccountId: 'snapshot', newCharges: 900 } })
    expect((await confirm(manual)).status).toBe(409)
    const refreshed = (await (await list(boss)).json() as BillImportDTO[]).find(r => r.id === row.id)!
    expect(refreshed).toMatchObject({ kind: 'revision', version: manual.version + 1, existing: { id: old.id, amount: 1600 } })
    expect((await confirm(manual)).status).toBe(409)
    expect((await confirm(refreshed)).status).toBe(200)
    expect(await db.bill.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({
      ...statement, id: old.id, minimumPayment: 0, newCharges: 900, status: 'paid',
      paidAt, paidByAutoDebit: true, transferredAt: paidAt, transferredAmount: 1600, transferredAccountId: 'snapshot',
    })
    expect(processNewBill).not.toHaveBeenCalled()
    expect(await queueEmailImport({ ...part, kind: 'body' })).toMatchObject({ id: row.id, status: 'confirmed' })
  })

  it('deduplicates stable parts, enforces dismissal, and permits deliberate manual re-upload', async () => {
    const bank = await makeBank()
    const part = { bankId: bank.id, userId, mailboxKey: 'mailbox', sourceEmailId: 'msg', partKey: 'pdf:' + 'b'.repeat(64) }
    const row = await queueEmailImport({ ...part, kind: 'revision', parsed: { ...statement, lateFees: 0 }, pdf: Buffer.from('dummy') })
    expect(await findEmailImport({ ...part, sourceEmailId: 'forwarded', mailboxKey: 'different' })).toMatchObject({ id: row.id })
    expect((await dismiss(row.id)).status).toBe(200)
    expect((await dismiss(row.id)).status).toBe(200)
    expect(await queueEmailImport({ ...part, kind: 'pdf', parsed: statement })).toMatchObject({ status: 'dismissed' })
    expect((await confirm(row)).status).toBe(409)
    const bytes = await makePdf(password)
    const uploaded = await (await upload(bank.id, bytes, boss)).json()
    await dismiss(uploaded.id)
    expect(await (await upload(bank.id, bytes, boss)).json()).toMatchObject({ id: uploaded.id, status: 'pending' })
    const bill = await db.bill.create({ data: { ...statement, bankId: bank.id } })
    const handled = { ...part, partKey: 'pdf:' + 'f'.repeat(64), billId: bill.id }
    await db.$transaction(tx => recordHandledEmailImport(tx, handled))
    expect(await findEmailImport(handled)).toMatchObject({ status: 'confirmed' })
  })

  it('keeps readable graphics-only and unrecognized PDFs for manual completion', async () => {
    const llm = await import('@/services/llm-parser.js')
    const provider = vi.spyOn(llm, 'getLlmProvider').mockResolvedValue(llm.LlmProvider.None)
    try {
      for (const content of ['100 60 80 80 re f', 'BT /F1 14 Tf 20 90 Td (Monthly statement) Tj ET']) {
        const bank = await makeBank()
        const bytes = await makePdf(password, content)
        const envelope = await upload(bank.id, bytes, boss)
        expect(envelope.status).toBe(200)
        const row = await envelope.json()
        expect(row).toMatchObject({ kind: 'pdf', hasPdf: true, parsed: null, parseSource: null, canConfirm: false, canEditManual: true })
        expect((await upload(bank.id, await makePdf(password), boss, { pendingId: row.id, version: String(row.version) })).status).toBe(400)
        expect(await (await upload(bank.id, bytes, boss)).json()).toEqual(row)
        expect((await confirm(row)).status).toBe(422)
        const manual = await (await post('/bill-imports/' + row.id + '/preview', { ...statement, version: row.version }, boss)).json()
        expect(manual).toMatchObject({ id: row.id, canConfirm: true, canEditManual: true, parseSource: 'manual' })
        const { billId } = await (await confirm(manual)).json()
        const bill = await db.bill.findUniqueOrThrow({ where: { id: billId } })
        expect(bill).toMatchObject({ ...statement, parseSource: 'manual' })
        expect(fs.readFileSync(path.join(dataDir, bill.pdfPath!))).toEqual(Buffer.from(bytes))
      }
    } finally {
      provider.mockRestore()
    }
  })

  it('allows correcting a complete email summary while preserving other known fields', async () => {
    const bank = await makeBank()
    const row = await queueEmailImport({ bankId: bank.id, userId, mailboxKey: 'box', sourceEmailId: 'msg', partKey: 'body',
      kind: 'body', parsed: { ...statement, lateFees: 0 }, parseSource: 'body' })
    expect(row).toMatchObject({ canConfirm: true, canEditManual: true })
    const manual = await (await post('/bill-imports/' + row.id + '/preview', { ...statement, amount: 1300, version: row.version }, boss)).json()
    expect(manual).toMatchObject({ parseSource: 'manual', parsed: { ...statement, amount: 1300, lateFees: 0 }, canEditManual: true })
    expect(await db.bill.count({ where: { bankId: bank.id } })).toBe(0)
  })

  it('rejects a bogus document, oversized upload, and missing multipart fields', async () => {
    const bank = await makeBank()
    expect((await upload(bank.id, new TextEncoder().encode('not a pdf'), boss)).status).toBe(400)
    expect((await upload(bank.id, new TextEncoder().encode('%PDF-this is a truncated document'), boss)).status).toBe(422)
    expect((await upload(bank.id, new Uint8Array(MAX_UPLOAD_BYTES + 1), boss)).status).toBe(413)
    expect((await post('/bill-imports/upload', { bankId: bank.id, file: '/tmp/example.pdf' }, boss)).status).toBe(400)
  })
})
