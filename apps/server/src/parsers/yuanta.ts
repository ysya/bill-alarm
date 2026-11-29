import type { BillEmailParser } from './types.js'
import { parseAmount, parseDate, extractBillingPeriod, deriveBillingPeriod } from './utils.js'

/**
 * 元大銀行帳單解析器
 *
 * PDF 格式特徵（header 一行、值一行）：
 * 前期帳單總額 已繳款(含回饋/調整) 本期應繳總額 本期最低應繳金額 繳款截止日
 * -34,745 0 -24,117 0 115/03/26
 *
 * 帳期：「115年02月信用卡消費明細表」
 * 金額可能為負數（溢繳/信用餘額），保留正負號、不取絕對值——與 LLM 慣例一致
 * （負數＝溢繳，見 llm-parser.ts），sanityCheck（email-parser.ts）比較最低應繳
 * 金額時才另外取絕對值。
 */
export const yuantaParser: BillEmailParser = {
  bankCode: 'yuanta',
  parseStatementDetails: extractStatementDetails,

  parse(text) {
    const amount = extractAmount(text)
    const dueDate = extractDueDate(text)
    if (amount == null || !dueDate) return null

    return {
      ...extractStatementDetails(text),
      amount,
      minimumPayment: extractMinimumPayment(text),
      dueDate,
      billingPeriod: extractBillingPeriod(text) ?? deriveBillingPeriod(dueDate),
    }
  },
}

function extractStatementDetails(text: string) {
  // Rewards and adjustments are included in this bank's payment column.
  const row = text.match(/前期帳單總額\s+已繳款\(含回饋\/調整\)\s+本期應繳總額\s+本期最低應繳金額\s+繳款截止日\s+(-?\d[\d,]*)\s+(-?\d[\d,]*)\s+/)
  return row ? { previousAmountDue: parseAmount(row[1]), paymentsAndAdjustments: parseAmount(row[2]) } : null
}

function extractAmount(text: string): number | null {
  const match = text.match(
    /前期帳單總額[\s\S]*?繳款截止日\n-?[\d,]+\s+-?[\d,]+\s+(-?[\d,]+)/,
  )
  if (match) {
    return parseAmount(match[1])
  }
  return null
}

function extractDueDate(text: string): string | null {
  const match = text.match(
    /繳款截止日\n-?[\d,]+\s+-?[\d,]+\s+-?[\d,]+\s+-?[\d,]+\s+(\d{2,3})\/(\d{2})\/(\d{2})/,
  )
  if (match) {
    return parseDate(match[1], match[2], match[3])
  }
  return null
}

function extractMinimumPayment(text: string): number | undefined {
  const match = text.match(
    /前期帳單總額[\s\S]*?繳款截止日\n-?[\d,]+\s+-?[\d,]+\s+-?[\d,]+\s+([\d,]+)/,
  )
  if (match) {
    const amount = parseAmount(match[1])
    if (amount > 0) return amount
  }
  return undefined
}
