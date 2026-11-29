import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { fundingRemaining, isAwaitingDebit } from '@bill-alarm/shared/types'
import { setupTestDb } from '../../services/__tests__/helpers/test-db.js'

// Point DATA_DIR at an isolated temp dir BEFORE importing '@/index.js' (which
// transitively imports '@/paths.js'). DATA_DIR is captured as a module-level
// const on first import, same ordering requirement setupTestDb() already
// documents for DATABASE_URL/'@/prisma.js'.
const previousDataDir = process.env.DATA_DIR
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bill-alarm-pdf-test-'))
process.env.DATA_DIR = dataDir

setupTestDb()
process.env.LOG_LEVEL = 'silent'

const { default: app } = await import('@/index.js')
const { default: prisma } = await import('@/prisma.js')
const { PDF_DIR } = await import('@/paths.js')
const { encryptSecret } = await import('@/services/secrets.js')

function cookieOf(res: Response): string {
  return res.headers.get('set-cookie')?.split(';')[0] ?? ''
}

const PDF_PASSWORD = 'FixturePass123'

/**
 * Build a minimal, genuinely password-protected single-page PDF with mupdf
 * (already a server dependency — see services/pdf-parser.ts). This makes the
 * ownership-gate test below discriminating: if the gate on GET /:id/pdf were
 * removed, this exact file WOULD decrypt and serve successfully for a
 * foreign user too. A bill with no pdfPath at all (as used by the broader
 * tenant-isolation sweep) 404s either way and proves nothing about the gate
 * (MT4 carry-forward gap).
 */
async function buildEncryptedPdfFixture(password: string, lines: string[] = []): Promise<Buffer> {
  const mupdf = await import('mupdf')
  const doc = new mupdf.PDFDocument()
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'))
  const contents = ['BT /F1 12 Tf 18 TL 12 180 Td', ...lines.map(line => `(${line}) Tj T*`), 'ET'].join('\n')
  doc.insertPage(-1, doc.addPage([0, 0, 200, 200], 0, { Font: { F1: font } }, contents))
  const buf = doc.saveToBuffer(`encrypt=aes-256,owner-password=${password},user-password=${password}`)
  return Buffer.from(buf.asUint8Array())
}

const setup = await app.request('/api/auth/setup', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'boss', password: 'admin-password' }),
})
const boss = cookieOf(setup)
await app.request('/api/users', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: boss },
  body: JSON.stringify({ username: 'kid', password: 'member-password' }),
})
const kidLogin = await app.request('/api/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'kid', password: 'member-password' }),
})
const kid = cookieOf(kidLogin)

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
})

describe('bills: GET /:id/pdf ownership gate (discriminating, real encrypted PDF fixture)', () => {
  it('owner decrypts the real file; a foreign user is 404d before the file would ever be readable to them', async () => {
    const bossUser = await prisma.user.findUnique({ where: { username: 'boss' } })
    const bank = await prisma.bank.create({
      data: {
        name: 'PDF Fixture Bank',
        emailSenderPattern: 'pdf@pdf',
        emailSubjectPattern: 'pdf',
        pdfPassword: PDF_PASSWORD,
        userId: bossUser!.id,
      },
    })

    fs.mkdirSync(PDF_DIR, { recursive: true })
    const filename = `${bank.id}_fixture.pdf`
    fs.writeFileSync(path.join(PDF_DIR, filename), await buildEncryptedPdfFixture(PDF_PASSWORD))

    const bill = await prisma.bill.create({
      data: {
        bankId: bank.id,
        billingPeriod: '2026-07',
        amount: 999,
        dueDate: '2026-07-20',
        pdfPath: `pdfs/${filename}`,
      },
    })

    // Sanity check: the fixture is genuinely password-protected and genuinely
    // decryptable by the owner — this is what makes the foreign 404 below
    // meaningful rather than coincidental.
    const ownerRes = await app.request(`/api/bills/${bill.id}/pdf`, { headers: { Cookie: boss } })
    expect(ownerRes.status).toBe(200)
    expect(ownerRes.headers.get('content-type')).toBe('application/pdf')

    // Foreign user requesting the SAME bill: if the ownership gate in
    // GET /:id/pdf were removed, this request would decrypt fine too (same
    // real file on disk, same correct password on record) and return 200 —
    // so a 404 here actually discriminates the gate, unlike a bill with no
    // pdfPath at all.
    const foreignRes = await app.request(`/api/bills/${bill.id}/pdf`, { headers: { Cookie: kid } })
    expect(foreignRes.status).toBe(404)
  })
})

it('reads only supported statement details from a historical encrypted PDF without an LLM or payment changes', async () => {
  const owner = await prisma.user.findUniqueOrThrow({ where: { username: 'boss' } })
  const bank = await prisma.bank.upsert({
    where: { userId_code: { userId: owner.id, code: 'hsbc_tw' } },
    update: { pdfPassword: PDF_PASSWORD },
    create: {
      name: 'Statement details fixture', code: 'hsbc_tw', emailSenderPattern: 'details@test', emailSubjectPattern: 'bill',
      autoDebit: true, pdfPassword: PDF_PASSWORD, userId: owner.id,
    },
  })
  fs.mkdirSync(PDF_DIR, { recursive: true })
  const filename = `${bank.id}.pdf`
  fs.writeFileSync(path.join(PDF_DIR, filename), await buildEncryptedPdfFixture(PDF_PASSWORD, [
    '2026/04/15', '09.680%', '1,200', '1,200', '0', '450', '450', '45',
  ]))
  const bill = await prisma.bill.create({
    data: {
      bankId: bank.id, pdfPath: `pdfs/${filename}`, billingPeriod: '2026-03', dueDate: '2026-04-17', amount: 480,
      minimumPayment: 47, parseSource: 'template', transferredAt: new Date(), transferredAmount: 480,
    },
  })
  const previous = await prisma.bill.create({
    data: { bankId: bank.id, billingPeriod: '2026-02', dueDate: '2026-03-17', amount: 1200 },
  })
  const url = `/api/bills/${bill.id}/statement-details`
  expect((await app.request(url, { method: 'POST', headers: { Cookie: kid } })).status).toBe(404)
  expect((await prisma.bill.findUniqueOrThrow({ where: { id: bill.id } })).paymentsReceived).toBeNull()
  const llm = await import('@/services/llm-parser.js')
  const provider = vi.spyOn(llm, 'getLlmProvider')
  const parse = vi.spyOn(llm, 'parseBillWithLLM')
  try {
    let firstReadAt: Date | undefined
    for (let i = 0; i < 2; i++) {
      const res = await app.request(url, { method: 'POST', headers: { Cookie: boss } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ previousAmountDue: 1200, paymentsReceived: 1200, newCharges: 450 })
      const { updatedAt } = await prisma.bill.findUniqueOrThrow({ where: { id: bill.id } })
      if (firstReadAt) expect(updatedAt).toEqual(firstReadAt)
      firstReadAt = updatedAt
    }
    const detail = await app.request(`/api/bills/${bill.id}`, { headers: { Cookie: boss } })
    expect(await detail.json()).toMatchObject({
      canReadStatementDetails: true, amount: 480, minimumPayment: 47, dueDate: '2026-04-17', billingPeriod: '2026-03',
      status: 'pending', paidAt: null, parseSource: 'template', transferredAmount: 480,
      previousAmountDue: 1200, paymentsReceived: 1200, newCharges: 450, revolvingInterest: null, lateFees: null,
    })
    expect((await prisma.bill.findUniqueOrThrow({ where: { id: previous.id } })).status).toBe('pending')
    expect(provider).not.toHaveBeenCalled()
    expect(parse).not.toHaveBeenCalled()
  } finally {
    vi.restoreAllMocks()
  }
})

it('preserves actual funding when re-parsing a bill changes the amount owed', async () => {
  const user = await prisma.user.findUniqueOrThrow({ where: { username: 'boss' } })
  const bank = await prisma.bank.create({
    data: {
      name: 'Reparse Bank', emailSenderPattern: 'reparse@bank', emailSubjectPattern: 'bill',
      autoDebit: true, pdfPassword: PDF_PASSWORD, userId: user.id,
    },
  })
  fs.mkdirSync(PDF_DIR, { recursive: true })
  const filename = `${bank.id}.pdf`
  fs.writeFileSync(path.join(PDF_DIR, filename), await buildEncryptedPdfFixture(PDF_PASSWORD))
  const bill = await prisma.bill.create({
    data: {
      bankId: bank.id, billingPeriod: '2026-06', dueDate: '2026-07-20', amount: 4200,
      transferredAt: new Date(), transferredAmount: 4200, pdfPath: `pdfs/${filename}`,
    },
  })
  const llm = await import('@/services/llm-parser.js')
  vi.spyOn(llm, 'getLlmProvider').mockResolvedValueOnce(llm.LlmProvider.Gemini)
  vi.spyOn(llm, 'parseBillWithLLM').mockResolvedValueOnce({
    amount: 5200, dueDate: bill.dueDate, billingPeriod: bill.billingPeriod,
  })
  try {
    const res = await app.request(`/api/bills/${bill.id}/reparse`, { method: 'POST', headers: { Cookie: boss } })
    expect(res.status).toBe(200)
    const updated = await res.json()
    expect(updated).toMatchObject({ amount: 5200, transferredAmount: 4200 })
    expect(fundingRemaining(updated)).toBe(1000)
    expect(isAwaitingDebit(updated)).toBe(false)

    // A user can edit the bill while the provider processes the original text.
    vi.mocked(llm.getLlmProvider).mockResolvedValueOnce(llm.LlmProvider.Gemini)
    vi.mocked(llm.parseBillWithLLM).mockImplementationOnce(async () => {
      await prisma.bill.update({ where: { id: bill.id }, data: { amount: 5700 } })
      return { amount: 5100, dueDate: bill.dueDate, billingPeriod: bill.billingPeriod }
    })
    const stale = await app.request(`/api/bills/${bill.id}/reparse`, { method: 'POST', headers: { Cookie: boss } })
    expect(stale.status).toBe(409)
    expect((await prisma.bill.findUniqueOrThrow({ where: { id: bill.id } })).amount).toBe(5700)
  } finally {
    vi.restoreAllMocks()
  }
})

describe('bills: GET /:id/pdf decrypts an at-rest-encrypted bank.pdfPassword (secrets choke point)', () => {
  let originalKey: string | undefined

  beforeEach(() => {
    originalKey = process.env.ENCRYPTION_KEY
    process.env.ENCRYPTION_KEY = 'bills-pdf-secrets-test-key'
  })

  afterEach(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = originalKey
  })

  it('a bank.pdfPassword stored as enc:v1: ciphertext is decrypted correctly to open the real PDF', async () => {
    const bossUser = await prisma.user.findUnique({ where: { username: 'boss' } })
    const bank = await prisma.bank.create({
      data: {
        name: 'PDF Fixture Bank (encrypted at rest)',
        emailSenderPattern: 'pdf-enc@pdf',
        emailSubjectPattern: 'pdf-enc',
        // Simulates what routes/banks.ts's write path produces: the real
        // encryptSecret(), not a hand-rolled fake ciphertext.
        pdfPassword: encryptSecret(PDF_PASSWORD),
        userId: bossUser!.id,
      },
    })

    fs.mkdirSync(PDF_DIR, { recursive: true })
    const filename = `${bank.id}_fixture.pdf`
    fs.writeFileSync(path.join(PDF_DIR, filename), await buildEncryptedPdfFixture(PDF_PASSWORD))

    const bill = await prisma.bill.create({
      data: {
        bankId: bank.id,
        billingPeriod: '2026-07',
        amount: 555,
        dueDate: '2026-07-21',
        pdfPath: `pdfs/${filename}`,
      },
    })

    // If GET /:id/pdf still read bank.pdfPassword raw (the enc:v1: ciphertext)
    // instead of decrypting it first, decryptPdf would be handed the wrong
    // password and this would 404 (caught by the route's catch-all).
    const res = await app.request(`/api/bills/${bill.id}/pdf`, { headers: { Cookie: boss } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
  })
})

describe('bills: GET /:id/pdf surfaces an ENCRYPTION_KEY misconfiguration instead of a misleading 404', () => {
  let originalKey: string | undefined

  beforeEach(() => {
    originalKey = process.env.ENCRYPTION_KEY
  })

  afterEach(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = originalKey
  })

  it('bank.pdfPassword stored as enc:v1: ciphertext but ENCRYPTION_KEY unset at read time returns 500 with the misconfiguration message, not a 404', async () => {
    const bossUser = await prisma.user.findUnique({ where: { username: 'boss' } })

    // Produce genuine enc:v1: ciphertext the way routes/banks.ts's write path
    // would, using a key that is then removed — simulates ENCRYPTION_KEY
    // going missing/rotated while encrypted data still sits in the DB.
    process.env.ENCRYPTION_KEY = 'misconfig-test-key-then-removed'
    const ciphertext = encryptSecret('WouldHaveBeenDecryptedPass')
    delete process.env.ENCRYPTION_KEY

    const bank = await prisma.bank.create({
      data: {
        name: 'PDF Fixture Bank (misconfigured encryption)',
        emailSenderPattern: 'pdf-misconf@pdf',
        emailSubjectPattern: 'pdf-misconf',
        pdfPassword: ciphertext,
        userId: bossUser!.id,
      },
    })

    fs.mkdirSync(PDF_DIR, { recursive: true })
    const filename = `${bank.id}_fixture.pdf`
    // Content is irrelevant: getBankPdfPassword throws (evaluated as decryptPdf's
    // argument) before decryptPdf's body ever runs, as long as the file exists so
    // fs.readFile succeeds first and the throw is attributable to the misconfig.
    fs.writeFileSync(path.join(PDF_DIR, filename), Buffer.from('placeholder, never read'))

    const bill = await prisma.bill.create({
      data: {
        bankId: bank.id,
        billingPeriod: '2026-07',
        amount: 777,
        dueDate: '2026-07-23',
        pdfPath: `pdfs/${filename}`,
      },
    })

    const res = await app.request(`/api/bills/${bill.id}/pdf`, { headers: { Cookie: boss } })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toContain('ENCRYPTION_KEY')
  })
})
