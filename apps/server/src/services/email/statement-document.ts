import path from 'node:path'
import type { ParsedBill } from '@bill-alarm/shared/types'
import type { ScanErrorStage } from '@bill-alarm/shared/scan'
import type { Bank } from '../../../generated/prisma/client.js'
import { parseBill, type ParseSource } from '../bill-parser.js'
import { extractPdfText } from '../pdf-parser.js'
import { getBankPdfPassword } from '../secrets.js'

export type ScanIssue = { stage: ScanErrorStage; reason: string }

type DocumentResult =
  | { kind: 'statement'; parsed: ParsedBill; source: ParseSource; snippet: string }
  | { kind: 'account-summary' | 'unrecognized' }
  | { kind: 'failed'; issue: ScanIssue }

export function isPaymentSlip(bankCode: string | null, filename: string): boolean {
  const name = path.win32.basename(filename)
  if (bankCode === 'sinopac') return /^永豐銀行信用卡繳款聯\.pdf$/i.test(name)
  return bankCode === 'taishin' && /^TSB_PaymentSlip_[^.]+\.pdf$/i.test(name)
}

export async function inspectStatementPdf(bank: Bank, subject: string, bytes: Buffer, solePdf: boolean): Promise<DocumentResult> {
  let text: string | null
  try {
    text = await extractPdfText(bytes, getBankPdfPassword(bank))
  } catch (error) {
    const issue: ScanIssue = (error as Error).message.includes('密碼')
      ? { stage: 'pdf_password', reason: 'PDF 密碼錯誤，請至銀行管理更新密碼' }
      : { stage: 'pdf_extract', reason: 'PDF 文字擷取失敗' }
    return { kind: 'failed', issue }
  }
  if (!text) return { kind: 'failed', issue: { stage: 'pdf_extract', reason: 'PDF 沒有可讀的文字' } }

  const compact = text.replace(/\s+/g, '')
  const cardFields = /本期應繳|最低應繳|繳款截止|應繳總額|最後繳款日|信用卡(?:電子)?帳單/.test(compact)
    || /statement\s+balance|payment\s+due\s+date|minimum\s+payment/i.test(text)
  if (bank.code === 'chb' && compact.includes('綜合對帳單') && !cardFields
    && !compact.includes('信用卡') && !subject.includes('信用卡')) {
    return { kind: 'account-summary' }
  }

  try {
    const outcome = await parseBill(text, bank, { allowLlm: solePdf || cardFields })
    if (outcome.bill && outcome.source) {
      return { kind: 'statement', parsed: outcome.bill, source: outcome.source, snippet: text.slice(0, 500) }
    }
    const failure = outcome.attempts.find(attempt => attempt.retryable)
    if (failure || cardFields) {
      return { kind: 'failed', issue: { stage: 'parse_failed', reason: failure?.error ?? outcome.attempts.at(-1)?.error ?? '無法解析帳單' } }
    }
    return { kind: 'unrecognized' }
  } catch {
    return { kind: 'failed', issue: { stage: 'parse_failed', reason: 'PDF 解析失敗，請重試此封郵件' } }
  }
}
