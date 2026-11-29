import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { daysUntil } from '@bill-alarm/shared/date'
import type { ScanErrorStage } from '@bill-alarm/shared/scan'
import { BillStatus, statementDetailsFrom, type ParsedBill } from '@bill-alarm/shared/types'
import type { Bank, Bill } from '../../../generated/prisma/client.js'
import { PDF_DIR } from '@/paths.js'
import prisma from '@/prisma.js'
import { parseBill, type ParseSource } from '../bill-parser.js'
import { findEmailImport, queueEmailImport, recordHandledEmailImport, statementDiffers } from '../bill-imports.js'
import { extractPdfText, getPdfBuffers } from '../pdf-parser.js'
import { getBankPdfPassword } from '../secrets.js'
import { readStatementBody } from './statement-body.js'
import type { EmailMessage } from './types.js'

type ScanIssue = { stage: ScanErrorStage; reason: string }
type EmailPart = { bankId: string; userId: string; mailboxKey: string; sourceEmailId: string; partKey: string }
type PdfStatement = { part: EmailPart; bytes: Buffer; snippet: string; parsed: ParsedBill; source: ParseSource }

function sanityWarning(parsed: ParsedBill): string | undefined {
  if (!Number.isFinite(parsed.amount)) return '金額非數字'
  if (Math.abs(parsed.amount) > 500_000) return '金額超出合理範圍'
  if (parsed.minimumPayment != null && parsed.minimumPayment > Math.abs(parsed.amount)) return '最低應繳超過本期應繳總額'
  const days = daysUntil(parsed.dueDate)
  if (days < -90) return '繳款截止日在過去 90 天以前'
  if (days > 90) return '繳款截止日超過未來 90 天'
}

async function fileNewStatement(candidate: PdfStatement): Promise<Bill> {
  const { part, parsed, bytes, snippet, source } = candidate
  const filename = `${randomUUID()}.pdf`
  const file = path.join(PDF_DIR, filename)
  await fs.mkdir(PDF_DIR, { recursive: true })
  await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
  try {
    return await prisma.$transaction(async tx => {
      const bill = await tx.bill.create({
        data: {
          bankId: part.bankId, sourceEmailId: part.sourceEmailId,
          amount: parsed.amount, minimumPayment: parsed.minimumPayment, billingPeriod: parsed.billingPeriod, dueDate: parsed.dueDate,
          ...statementDetailsFrom(parsed), status: parsed.amount <= 0 ? BillStatus.NO_PAYMENT : BillStatus.PENDING,
          parseSource: source, rawEmailSnippet: snippet, pdfPath: `pdfs/${filename}`,
        },
      })
      await recordHandledEmailImport(tx, { ...part, billId: bill.id })
      return bill
    })
  } catch (error) {
    await fs.unlink(file)
    throw error
  }
}

// Older bills have no attachment receipts. Recognize their exact saved PDF
// even after the user has corrected the statement fields manually.
async function legacyAttachment(bankId: string, msgId: string) {
  const filename = `${bankId}_${msgId.replace(/[^A-Za-z0-9_-]/g, '')}.pdf`
  const bill = await prisma.bill.findFirst({
    where: { bankId, sourceEmailId: msgId, pdfPath: `pdfs/${filename}` }, select: { id: true },
  })
  if (!bill) return
  try {
    const bytes = await fs.readFile(path.join(PDF_DIR, filename))
    return { billId: bill.id, hash: createHash('sha256').update(bytes).digest('hex') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function handleCandidate(candidate: PdfStatement, candidates: PdfStatement[], info: { subject: string; receivedAt: Date | null }) {
  const { parsed, part, bytes, source } = candidate
  const existing = await prisma.bill.findUnique({
    where: { bankId_billingPeriod: { bankId: part.bankId, billingPeriod: parsed.billingPeriod } },
  })
  const identical = existing
    ? !statementDiffers(existing, parsed) && existing
    : await prisma.bill.findFirst({ where: { bankId: part.bankId, amount: parsed.amount, dueDate: parsed.dueDate } })
  if (identical) {
    await recordHandledEmailImport(prisma, { ...part, billId: identical.id })
    return { kind: 'identical' as const }
  }
  const ambiguous = candidates.some(other => other !== candidate && other.parsed.billingPeriod === parsed.billingPeriod
    && (statementDiffers(parsed, other.parsed) || statementDiffers(other.parsed, parsed)))
  const warning = sanityWarning(parsed)
  if (warning || existing || ambiguous) {
    const note = warning || (ambiguous ? '同封信有多份同帳期的帳單，請確認應採用的內容' : undefined)
    await queueEmailImport({ ...part, ...info, kind: existing ? 'revision' : 'pdf', parsed, parseSource: source, pdf: bytes, warning: note })
    return { kind: 'review' as const, warning }
  }
  return { kind: 'created' as const, bill: await fileNewStatement(candidate) }
}

function completedKey(mailboxKey: string, messageId: string) {
  return 'complete-' + createHash('sha256').update(JSON.stringify([mailboxKey, messageId])).digest('hex')
}

export async function completedEmailIds(bankIds: string[], mailboxKey: string | undefined, messageIds: string[]) {
  const completed = new Set<string>()
  if (!mailboxKey) return completed
  for (let offset = 0; offset < messageIds.length; offset += 200) {
    const keys = messageIds.slice(offset, offset + 200).map(id => completedKey(mailboxKey, id))
    const rows = await prisma.billImport.findMany({
      where: { bankId: { in: bankIds }, sourceKey: { in: keys } }, select: { sourceEmailId: true },
    })
    for (const row of rows) if (row.sourceEmailId) completed.add(row.sourceEmailId)
  }
  return completed
}

export async function markEmailComplete(bankId: string, mailboxKey: string, sourceEmailId: string) {
  const key = { bankId, sourceKey: completedKey(mailboxKey, sourceEmailId) }
  await prisma.billImport.upsert({
    where: { bankId_sourceKey: key }, update: {},
    create: { ...key, sourceEmailId, kind: 'scan_receipt', status: 'confirmed' },
    select: { id: true },
  })
}

export async function processStatementEmail(bank: Bank, email: EmailMessage, mailboxKey: string | undefined) {
  const issues: ScanIssue[] = []
  let unreadableArchive = false
  const pdfs = await getPdfBuffers(email.attachments, () => { unreadableArchive = true })
  if (unreadableArchive) issues.push({ stage: 'pdf_extract', reason: '壓縮附件無法完整讀取，請檢查原信或手動匯入 PDF' })
  const partBase = {
    bankId: bank.id, userId: bank.userId, sourceEmailId: email.id,
    mailboxKey: mailboxKey ?? createHash('sha256').update(JSON.stringify([email.fromAddress, email.date, email.subject, email.text, email.html])).digest('hex'),
  }
  const info = { subject: email.subject.replace(/https?:\/\/\S+/gi, '').trim(), receivedAt: email.date }
  const bills: Bill[] = []
  const candidates: PdfStatement[] = []
  const seen = new Set<string>()
  const legacy = pdfs.length ? await legacyAttachment(bank.id, email.id) : undefined
  let recognizedPdf = false
  let recognizedBody = false
  let reviewCount = 0
  let reason = '無可辨識的帳單內容'
  let unrecognizedPdfError: ScanIssue | undefined

  for (const bytes of pdfs) {
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (seen.has(hash)) continue
    seen.add(hash)
    const part = { ...partBase, partKey: `pdf:${hash}` }
    const receipt = await findEmailImport(part)
    if (receipt || legacy?.hash === hash) {
      if (!receipt && legacy) await recordHandledEmailImport(prisma, { ...part, billId: legacy.billId })
      recognizedPdf = true
      reason = receipt?.status === 'pending' ? '帳單已在待確認清單' : '此信件已處理過'
      continue
    }

    let text: string | null
    try {
      text = await extractPdfText(bytes, getBankPdfPassword(bank))
    } catch (error) {
      const password = (error as Error).message.includes('密碼')
      issues.push(password
        ? { stage: 'pdf_password', reason: 'PDF 密碼錯誤，請至銀行管理更新密碼' }
        : { stage: 'pdf_extract', reason: 'PDF 文字擷取失敗' })
      continue
    }
    if (!text) {
      issues.push({ stage: 'pdf_extract', reason: 'PDF 沒有可讀的文字' })
      continue
    }

    const looksLikeStatement = /本期應繳|最低應繳|繳款截止|應繳總額|最後繳款日|信用卡(?:電子)?帳單|statement balance|payment due date|minimum payment/i.test(text)
    let outcome
    try {
      outcome = await parseBill(text, bank, { allowLlm: pdfs.length === 1 || looksLikeStatement })
    } catch {
      issues.push({ stage: 'parse_failed', reason: 'PDF 解析失敗，請重試此封郵件' })
      continue
    }
    if (outcome.bill && outcome.source) {
      recognizedPdf = true
      candidates.push({ part, bytes, snippet: text.slice(0, 500), parsed: outcome.bill, source: outcome.source })
    } else {
      const error: ScanIssue = { stage: 'parse_failed', reason: outcome.attempts.at(-1)?.error ?? '無法解析帳單' }
      if (looksLikeStatement) issues.push(error)
      else unrecognizedPdfError = error
    }
  }

  for (const candidate of candidates) {
    try {
      const outcome = await handleCandidate(candidate, candidates, info)
      if (outcome.kind === 'created') bills.push(outcome.bill)
      else if (outcome.kind === 'identical') reason = '已存在相同帳單'
      else {
        reviewCount++
        if (outcome.warning) issues.push({ stage: 'sanity_check', reason: `解析結果異常（${outcome.warning}），請確認匯入內容` })
      }
    } catch {
      // Other attachments already filed still need their normal notifications.
      issues.push({ stage: 'unexpected', reason: '儲存 PDF 帳單失敗，請重試此封郵件' })
    }
  }

  if (!recognizedPdf) {
    const body = readStatementBody(email)
    if (body) {
      recognizedBody = true
      const part = { ...partBase, partKey: 'body' }
      const previous = await findEmailImport(part)
      if (!previous) {
        const { parsed } = body
        // A complete summary already received as a PDF does not need a second review.
        const existing = parsed.amount != null && parsed.dueDate && parsed.billingPeriod
          ? await prisma.bill.findUnique({ where: { bankId_billingPeriod: { bankId: bank.id, billingPeriod: parsed.billingPeriod } } })
          : null
        if (existing && !statementDiffers(existing, parsed as ParsedBill)) {
          await recordHandledEmailImport(prisma, { ...part, billId: existing.id })
          reason = '已存在相同帳單'
        } else {
          await queueEmailImport({ ...part, ...info, ...body, parseSource: body.kind === 'body' ? 'body' : undefined })
          reviewCount++
        }
      } else reason = previous.status === 'pending' ? '帳單已在待確認清單' : '此信件已處理過'
    } else if (unrecognizedPdfError && !issues.length) {
      issues.push(unrecognizedPdfError)
    }
  }

  if (reviewCount) reason = `有 ${reviewCount} 份帳單待確認`
  const complete = !issues.length && (recognizedPdf || recognizedBody)
  return { bills, issues, reviewCount, reason, complete }
}
