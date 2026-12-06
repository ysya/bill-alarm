import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isValidYMD, todayYMD } from '@bill-alarm/shared/date'
import type { BillImportDTO, BillImportKind, BillImportStatus } from '@bill-alarm/shared/bill-imports'
import { BillStatus, statementDetailKeys, statementDetailsFrom, type ParsedBill } from '@bill-alarm/shared/types'
import type { Bill, BillImport, Prisma } from '../../generated/prisma/client.js'
import { PDF_DIR } from '@/paths.js'
import prisma from '@/prisma.js'
import { parseBill, type ParseSource } from './bill-parser.js'
import { extractPdfText } from './pdf-parser.js'
import { getBankPdfPassword } from './secrets.js'
import { processNewBill } from './notification.js'
import { logger } from '@/index.js'

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const bankName = { bank: { select: { name: true } } } as const
const withoutPdf = { pdf: true } as const
type PublicRow = Omit<BillImport, 'pdf'> & { bank: { name: string } }
type ImportStatus = 400 | 404 | 409 | 413 | 422

export class BillImportError extends Error {
  constructor(public readonly status: ImportStatus, message: string) { super(message) }
}

const missing = () => new BillImportError(404, '找不到對應的匯入項目或銀行')
const changed = () => new BillImportError(409, '預覽已變更，請重新檢視後再確認')
const int32 = (n: unknown): n is number => Number.isInteger(n) && Number(n) >= -2147483648 && Number(n) <= 2147483647

function completeStatement(parsed: Partial<ParsedBill> | null): parsed is ParsedBill {
  return !!parsed && int32(parsed.amount)
    && (parsed.minimumPayment == null || (int32(parsed.minimumPayment) && parsed.minimumPayment >= 0))
    && typeof parsed.dueDate === 'string' && isValidYMD(parsed.dueDate)
    && typeof parsed.billingPeriod === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(parsed.billingPeriod)
    && statementDetailKeys.every(key => parsed[key] == null || int32(parsed[key]))
}

function canEditManual(row: Pick<BillImport, 'kind' | 'status' | 'parseSource'>, parsed: Partial<ParsedBill> | null) {
  return row.status === 'pending' && (row.kind === 'body' || row.kind === 'link'
    || row.parseSource === 'manual' || row.parseSource === 'body' || !completeStatement(parsed))
}

function dto(row: PublicRow): BillImportDTO {
  const parsed = row.parsed ? JSON.parse(row.parsed) as Partial<ParsedBill> : null
  const existing: BillImportDTO['existing'] = row.existing ? JSON.parse(row.existing) : null
  const kind = existing && completeStatement(parsed) && statementDiffers(existing, parsed) ? 'revision' : row.kind as BillImportKind
  return {
    id: row.id, bankId: row.bankId, bankName: row.bank.name,
    kind, status: row.status as BillImportStatus, version: row.version,
    warning: row.warning, subject: row.subject, receivedAt: row.receivedAt?.toISOString() ?? null,
    parsed, existing, parseSource: row.parseSource, hasPdf: Boolean(row.pdfHash),
    canConfirm: row.status === 'pending' && completeStatement(parsed),
    canEditManual: canEditManual(row, parsed),
    billId: row.billId, createdAt: row.createdAt.toISOString(),
  }
}

function snapshot(bill: Bill | null) {
  if (!bill) return null
  return JSON.stringify({
    id: bill.id, updatedAt: bill.updatedAt.toISOString(), amount: bill.amount, minimumPayment: bill.minimumPayment ?? undefined,
    dueDate: bill.dueDate, billingPeriod: bill.billingPeriod, ...statementDetailsFrom(bill),
  })
}

export function statementDiffers(existing: Omit<ParsedBill, 'minimumPayment'> & { minimumPayment?: number | null }, parsed: ParsedBill): boolean {
  return existing.amount !== parsed.amount || existing.dueDate !== parsed.dueDate
    || existing.billingPeriod !== parsed.billingPeriod
    || (parsed.minimumPayment != null && existing.minimumPayment !== parsed.minimumPayment)
    || statementDetailKeys.some(key => parsed[key] != null && existing[key] !== parsed[key])
}

function existingBill(db: Prisma.TransactionClient, bankId: string, period: string | undefined) {
  if (!period) return null
  return db.bill.findUnique({ where: { bankId_billingPeriod: { bankId, billingPeriod: period } } })
}

export async function listBillImports(userId: string) {
  const rows = await prisma.billImport.findMany({
    where: { status: 'pending', bank: { userId } }, include: bankName, omit: withoutPdf,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  return rows.map(dto)
}

export async function pendingImportPdf(userId: string, id: string) {
  const row = await prisma.billImport.findFirst({
    where: { id, status: 'pending', bank: { userId } }, select: { pdf: true },
  })
  if (!row?.pdf) throw missing()
  return row.pdf
}

type EmailPart = { bankId: string, sourceEmailId: string, mailboxKey: string, partKey: string }

function sourceKey(part: EmailPart) {
  if (/^pdf:[a-f0-9]{64}$/.test(part.partKey)) return { bankId: part.bankId, sourceKey: part.partKey }
  return { bankId: part.bankId, sourceKey: 'mail-' + createHash('sha256')
    .update(JSON.stringify([part.mailboxKey, part.sourceEmailId, part.partKey])).digest('hex') }
}

export function findEmailImport(part: EmailPart & { userId: string }) {
  return prisma.billImport.findFirst({
    where: { ...sourceKey(part), bank: { userId: part.userId } }, select: { id: true, status: true, billId: true, parseSource: true },
  })
}

export async function recordSkippedEmailPart(part: EmailPart) {
  const key = sourceKey(part)
  await prisma.billImport.upsert({
    where: { bankId_sourceKey: key }, update: {},
    create: { ...key, sourceEmailId: part.sourceEmailId, kind: 'scan_receipt', status: 'confirmed' },
    select: { id: true },
  })
}

// Called inside the same transaction that files the owner's original attachment.
export async function recordHandledEmailImport(tx: Prisma.TransactionClient, part: EmailPart & { billId: string }) {
  const key = sourceKey(part)
  await tx.billImport.upsert({
    where: { bankId_sourceKey: key }, update: {},
    create: { ...key, sourceEmailId: part.sourceEmailId, billId: part.billId, kind: 'pdf', status: 'confirmed' },
    select: { id: true },
  })
}

type EmailImport = EmailPart & {
  userId: string
  kind: BillImportKind
  receivedAt?: Date | null
  subject?: string
  warning?: string
  parsed?: Partial<ParsedBill>
  parseSource?: ParseSource | 'body' | null
  pdf?: Buffer
}

export async function queueEmailImport(part: EmailImport) {
  const bank = await prisma.bank.findFirst({ where: { id: part.bankId, userId: part.userId }, select: { id: true } })
  if (!bank) throw missing()
  const key = sourceKey(part)
  const bill = await existingBill(prisma, bank.id, part.parsed?.billingPeriod)
  const row = await prisma.billImport.upsert({
    where: { bankId_sourceKey: key }, update: {},
    create: {
      ...key, sourceEmailId: part.sourceEmailId, kind: part.kind, subject: part.subject?.slice(0, 300),
      warning: part.warning?.slice(0, 300), receivedAt: part.receivedAt, parsed: part.parsed ? JSON.stringify(part.parsed) : null,
      existing: snapshot(bill), parseSource: part.parseSource,
      pdf: part.pdf ? new Uint8Array(part.pdf) : undefined,
      pdfHash: part.pdf ? createHash('sha256').update(part.pdf).digest('hex') : undefined,
    },
    include: bankName, omit: withoutPdf,
  })
  return dto(row)
}

async function updatePreview(id: string, version: number, data: Prisma.BillImportUpdateManyMutationInput) {
  const updated = await prisma.billImport.updateMany({
    where: { id, version, status: 'pending' }, data: { ...data, version: { increment: 1 } },
  })
  if (!updated.count) throw changed()
  return dto(await prisma.billImport.findUniqueOrThrow({ where: { id }, include: bankName, omit: withoutPdf }))
}

export async function previewManual(userId: string, id: string, version: number, parsed: ParsedBill) {
  const row = await prisma.billImport.findFirst({ where: { id, bank: { userId } }, omit: withoutPdf })
  if (!row) throw missing()
  if (row.status !== 'pending' || row.version !== version) throw changed()
  const previous: Partial<ParsedBill> | null = row.parsed ? JSON.parse(row.parsed) : null
  if (!canEditManual(row, previous)) throw new BillImportError(409, '此 PDF 已有完整解析內容')
  if (!completeStatement(parsed)) throw new BillImportError(400, '請檢查帳期、整數金額與繳款截止日')
  return updatePreview(id, version, {
    parsed: JSON.stringify({ ...statementDetailsFrom(previous), ...parsed }), parseSource: 'manual', warning: null,
    existing: snapshot(await existingBill(prisma, row.bankId, parsed.billingPeriod)),
  })
}

export async function previewUpload(input: {
  userId: string, bankId: string, bytes: Buffer, password?: string, pendingId?: string, version?: number,
}) {
  const { userId, bankId, bytes, pendingId } = input
  if (bytes.length > MAX_UPLOAD_BYTES) throw new BillImportError(413, 'PDF 不得超過 10 MiB')
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new BillImportError(400, '請上傳 PDF 檔案')
  const bank = await prisma.bank.findFirst({ where: { id: bankId, userId } })
  if (!bank) throw missing()
  const pdfHash = createHash('sha256').update(bytes).digest('hex')
  const key = { bankId, sourceKey: 'pdf:' + pdfHash }
  const row = await prisma.billImport.findFirst({
    where: pendingId ? { id: pendingId, bankId } : key, include: bankName, omit: withoutPdf,
  })
  if (pendingId && !row) throw missing()
  if (row?.status === 'confirmed' && row.billId && await prisma.bill.count({ where: { id: row.billId, bankId } })) {
    if (pendingId && row.pdfHash !== pdfHash) throw changed()
    return dto(row)
  }
  if (pendingId && (row?.status !== 'pending' || row.version !== input.version)) throw changed()
  if (row?.status === 'pending' && row.pdfHash === pdfHash) return dto(row)
  if (pendingId && row) {
    if (row.sourceKey.startsWith('pdf:')) throw new BillImportError(400, '請使用「上傳 PDF」匯入另一份檔案')
    // The exact file can predate a manual edit or correction. Resolve the notice
    // to that bill without offering to overwrite it with the old file's values.
    const resolved = await prisma.$transaction(async tx => {
      const receipt = await tx.billImport.findUnique({ where: { bankId_sourceKey: key }, select: { status: true, billId: true } })
      if (receipt?.status !== 'confirmed' || !receipt.billId || !await tx.bill.count({ where: { id: receipt.billId, bankId } })) return null
      const updated = await tx.billImport.updateMany({
        where: { id: row.id, status: 'pending', version: row.version },
        data: { billId: receipt.billId, status: 'confirmed', pdfHash, pdf: null, version: { increment: 1 } },
      })
      if (!updated.count) throw changed()
      return tx.billImport.findUniqueOrThrow({ where: { id: row.id }, include: bankName, omit: withoutPdf })
    })
    if (resolved) return dto(resolved)
  }

  const password = input.password || getBankPdfPassword(bank)
  let text: string | null
  try {
    text = await extractPdfText(bytes, password)
  } catch (e) {
    if ((e as Error).message.includes('密碼')) throw new BillImportError(422, '請確認 PDF 密碼')
    throw new BillImportError(422, '無法讀取 PDF')
  }
  const outcome = text ? await parseBill(text, bank, { allowLlm: true }) : null
  const candidate = outcome?.bill ?? null
  const fromPdf = completeStatement(candidate) ? candidate : null
  // A linked email may already supply some fields even when the PDF is image-only.
  const fromNotice: Partial<ParsedBill> | null = row?.kind === 'body' || row?.kind === 'link'
    ? (row.parsed ? JSON.parse(row.parsed) : null) : null
  const parsed = fromPdf ?? fromNotice
  const data = {
    parsed: parsed ? JSON.stringify(parsed) : null, parseSource: (fromPdf ? outcome?.source : fromNotice ? row?.parseSource : null) ?? null,
    existing: snapshot(await existingBill(prisma, bankId, parsed?.billingPeriod)),
    pdf: new Uint8Array(bytes), pdfHash, kind: 'pdf',
    warning: fromPdf ? null : '無法從 PDF 辨識完整帳單，請核對並填寫帳單資料。',
  }
  if (row?.status === 'pending') return updatePreview(row.id, row.version, data)
  if (row) {
    // An explicit upload may recover a dismissed item or a subsequently deleted bill.
    const reopened = await prisma.billImport.updateMany({
      where: { id: row.id, version: row.version, status: row.status },
      data: { ...data, status: 'pending', billId: null, version: { increment: 1 } },
    })
    if (!reopened.count) throw changed()
    return dto(await prisma.billImport.findUniqueOrThrow({ where: { id: row.id }, include: bankName, omit: withoutPdf }))
  }
  return dto(await prisma.billImport.upsert({
    where: { bankId_sourceKey: key }, create: { ...key, ...data }, update: {}, include: bankName, omit: withoutPdf,
  }))
}

export async function dismissBillImport(userId: string, id: string, version?: number) {
  const count = await prisma.billImport.updateMany({
    where: { id, bank: { userId }, status: 'pending', version },
    data: { status: 'dismissed', pdf: null, version: { increment: 1 } },
  })
  if (count.count) return
  const row = await prisma.billImport.findFirst({ where: { id, bank: { userId } }, select: { status: true } })
  if (!row) throw missing()
  if (row.status === 'pending') throw changed()
  if (row.status !== 'dismissed') throw new BillImportError(409, '此項目已匯入')
}

export async function confirmBillImport(userId: string, id: string, version: number) {
  let writtenPath: string | undefined
  const result = await prisma.$transaction(async tx => {
    const row = await tx.billImport.findFirst({ where: { id, bank: { userId } }, include: { bank: true } })
    if (!row) throw missing()
    if (row.status === 'confirmed' && row.billId) {
      const bill = await tx.bill.findFirst({ where: { id: row.billId, bankId: row.bankId } })
      if (!bill) throw new BillImportError(409, '已匯入的帳單已刪除')
      return { bill, bank: row.bank, created: false }
    }
    if (row.status !== 'pending' || row.version !== version) throw changed()
    const parsed: Partial<ParsedBill> | null = row.parsed ? JSON.parse(row.parsed) : null
    if (!completeStatement(parsed)) throw new BillImportError(422, '請先補齊帳單資料或上傳 PDF')

    const existing = await existingBill(tx, row.bankId, parsed.billingPeriod)
    const current = snapshot(existing)
    if (current !== row.existing) {
      // Commit a refreshed comparison so the next review can explicitly accept it.
      await tx.billImport.update({ where: { id }, data: { existing: current, version: { increment: 1 } } })
      return null
    }
    const filed = {
      amount: parsed.amount, billingPeriod: parsed.billingPeriod, dueDate: parsed.dueDate,
      minimumPayment: parsed.minimumPayment, ...statementDetailsFrom(parsed),
    }
    let pdfPath: string | undefined
    if (row.pdf) {
      const filename = randomUUID() + '.pdf'
      await fs.mkdir(PDF_DIR, { recursive: true })
      const target = path.join(PDF_DIR, filename)
      await fs.writeFile(target, row.pdf, { mode: 0o600, flag: 'wx' })
      writtenPath = target
      pdfPath = 'pdfs/' + filename
    }
    const status = existing?.status === BillStatus.PAID ? BillStatus.PAID
      : parsed.amount <= 0 ? BillStatus.NO_PAYMENT
        : parsed.dueDate < todayYMD() ? BillStatus.OVERDUE : BillStatus.PENDING
    const data = { ...filed, status, pdfPath, parseSource: row.parseSource, rawEmailSnippet: pdfPath ? null : undefined }
    const bill = existing
      ? await tx.bill.update({ where: { id: existing.id }, data })
      : await tx.bill.create({ data: { ...data, bankId: row.bankId, sourceEmailId: row.sourceEmailId } })
    await tx.billImport.update({
      where: { id }, data: { status: 'confirmed', billId: bill.id, pdf: null, version: { increment: 1 } },
    })
    if (row.pdfHash && row.sourceKey !== 'pdf:' + row.pdfHash) {
      // An attachment uploaded to a notice also counts as filing those exact bytes.
      const key = { bankId: row.bankId, sourceKey: 'pdf:' + row.pdfHash }
      await tx.billImport.upsert({
        where: { bankId_sourceKey: key }, update: {},
        create: { ...key, status: 'confirmed', billId: bill.id, kind: 'pdf', pdfHash: row.pdfHash },
        select: { id: true },
      })
      await tx.billImport.updateMany({
        where: { ...key, OR: [{ status: 'pending', parsed: row.parsed }, { status: { in: ['dismissed', 'confirmed'] } }] },
        data: { status: 'confirmed', billId: bill.id, pdf: null, version: { increment: 1 } },
      })
    }
    return { bill, bank: row.bank, created: !existing }
  }).catch(async (err: unknown) => {
    if (writtenPath) await fs.unlink(writtenPath).catch(() => {})
    throw err
  })
  if (!result) throw changed()
  if (result.created) {
    await processNewBill(result.bill, result.bank).catch(() => logger.error('Failed to notify owner about an imported bill'))
  }
  return result.bill.id
}
