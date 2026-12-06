import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { daysUntil } from '@bill-alarm/shared/date'
import { BillStatus, statementDetailsFrom, type ParsedBill } from '@bill-alarm/shared/types'
import type { Bank, Bill } from '../../../generated/prisma/client.js'
import { PDF_DIR } from '@/paths.js'
import prisma from '@/prisma.js'
import type { ParseSource } from '../bill-parser.js'
import { findEmailImport, queueEmailImport, recordHandledEmailImport, recordSkippedEmailPart, statementDiffers } from '../bill-imports.js'
import { collectEmailPdfs } from '../pdf-parser.js'
import { inspectStatementPdf, isPaymentSlip, type ScanIssue } from './statement-document.js'
import { readStatementBody } from './statement-body.js'
import type { EmailMessage } from './types.js'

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
  // Older receipts could mark a message complete while silently dropping a companion PDF.
  return 'complete-v2-' + createHash('sha256').update(JSON.stringify([mailboxKey, messageId])).digest('hex')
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
  const warnings: ScanIssue[] = []
  let unreadableArchive = false
  const attachments = await collectEmailPdfs(email.attachments, () => { unreadableArchive = true })
  const pdfs = attachments.filter(pdf => !isPaymentSlip(bank.code, pdf.filename))
  const paymentSlips = attachments.length - pdfs.length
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
  let accountSummaries = 0
  let reviewCount = 0
  let reason = '無可辨識的帳單內容'

  for (const { data: bytes } of pdfs) {
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (seen.has(hash)) continue
    seen.add(hash)
    const part = { ...partBase, partKey: `pdf:${hash}` }
    const receipt = await findEmailImport(part)
    if (receipt || legacy?.hash === hash) {
      if (!receipt && legacy) await recordHandledEmailImport(prisma, { ...part, billId: legacy.billId })
      // An unidentified attachment can recur alongside a different billing notice.
      recognizedPdf ||= !receipt || Boolean(receipt.billId || receipt.parseSource)
      reason = receipt?.status === 'pending' ? '帳單已在待確認清單' : '此信件已處理過'
      continue
    }

    // This decision depends on the message subject. Scope it to this mailbox and UID.
    const summaryPart = { ...partBase, partKey: `account-summary:${hash}` }
    if (bank.code === 'chb' && await findEmailImport(summaryPart)) {
      accountSummaries++
      continue
    }
    const document = await inspectStatementPdf(bank, email.subject, bytes, pdfs.length === 1)
    switch (document.kind) {
      case 'statement':
        recognizedPdf = true
        candidates.push({ part, bytes, parsed: document.parsed, source: document.source, snippet: document.snippet })
        break
      case 'account-summary':
        await recordSkippedEmailPart(summaryPart)
        accountSummaries++
        break
      case 'unrecognized':
        try {
          await queueEmailImport({
            ...part, ...info, kind: 'pdf', pdf: bytes,
            warning: '無法辨識這份 PDF 的用途。請開啟附件確認。若是帳單，可填寫資料匯入，其他文件可選擇忽略。',
          })
          reviewCount++
        } catch {
          issues.push({ stage: 'unexpected', reason: '無法將 PDF 加入待確認清單，請重試此封郵件' })
        }
        break
      case 'failed':
        issues.push(document.issue)
        break
    }
  }

  for (const candidate of candidates) {
    try {
      const outcome = await handleCandidate(candidate, candidates, info)
      if (outcome.kind === 'created') bills.push(outcome.bill)
      else if (outcome.kind === 'identical') reason = '已存在相同帳單'
      else {
        reviewCount++
        if (outcome.warning) warnings.push({ stage: 'sanity_check', reason: `解析結果異常（${outcome.warning}），請確認匯入內容` })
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
    }
  }

  const summary: string[] = []
  if (bills.length) summary.push(`已匯入 ${bills.length} 筆帳單`)
  if (reviewCount) summary.push(`有 ${reviewCount} 份文件待確認`)
  if (paymentSlips) summary.push(`略過 ${paymentSlips} 份繳款聯`)
  if (accountSummaries) summary.push(`略過 ${accountSummaries} 份綜合對帳單`)
  const skippedDocuments = paymentSlips + accountSummaries
  const complete = !issues.length && (attachments.length > 0 || recognizedBody)
  return { bills, issues: [...issues, ...warnings], reviewCount, skippedDocuments, complete, reason: summary.join('，') || reason }
}
