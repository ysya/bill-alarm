import type { BillEmailParser } from './types.js'
import { parseAmount, parseDate, deriveBillingPeriod } from './utils.js'

/**
 * 星展銀行（台灣）帳單解析器
 *
 * PDF 特徵：「帳務明細」表頭標籤是圖片，mupdf 只擷取值，每個值一行：
 *
 *   帳務明細 ____
 *   2024/12/26          ← 本期結帳日
 *   2025/01/13          ← 繳款截止日（零元／溢繳帳單印「無需繳款」）
 *   333,000             ← 信用額度
 *   33,300/333,000      ← 預借現金額度
 *   2024/11/27
 *   - 2024/12/26        ← 帳單週期
 *   7.99%至2025/02      ← 循環利率
 *   34,990              ← 上期應繳總額
 *   34,990              ← 繳款及調整（含退款、年費調整等）
 *   700                 ← 本期新增款項
 *   700                 ← 本期應繳總額（溢繳時為「-36,000〈溢繳〉」）
 *   500                 ← 本期最低應繳金額
 *
 * 帳期取自標題「2024年12月信用卡帳單」。
 * 「無需繳款」時沒有截止日，改用結帳日，帳單會以金額 ≤ 0 記為免繳。
 */
const SUMMARY = new RegExp([
  /帳務明細[\s_]*\n/,
  /\s*(\d{4})\/(\d{2})\/(\d{2})\s*\n/, // 結帳日
  /\s*(?:(\d{4})\/(\d{2})\/(\d{2})|無需繳款)\s*\n/, // 繳款截止日
  /(?:.*\n){4}/, // 信用額度、預借現金額度、帳單週期（兩行）
  /\s*\d+(?:\.\d+)?%.*\n/, // 循環利率
  /\s*(-?[\d,]+)\s*\n/, // 上期應繳總額
  /\s*(-?[\d,]+)\s*\n/, // 繳款及調整
  /\s*(-?[\d,]+)\s*\n/, // 本期新增款項
  /\s*(-?[\d,]+)(?:\s*〈溢繳〉)?\s*\n/, // 本期應繳總額
  /\s*(-?[\d,]+)\s*(?:\n|$)/, // 最低應繳金額
].map(r => r.source).join(''))

function extractSummary(text: string) {
  const m = text.match(SUMMARY)
  if (!m) return null
  const [, cy, cm, cd, dy, dm, dd, prev, paid, charges, total, minimum] = m
  return {
    statementDate: parseDate(cy, cm, cd),
    dueDate: dy ? parseDate(dy, dm, dd) : null,
    details: {
      previousAmountDue: parseAmount(prev),
      paymentsAndAdjustments: parseAmount(paid),
      newCharges: parseAmount(charges),
    },
    amount: parseAmount(total),
    minimumPayment: parseAmount(minimum),
  }
}

function extractBillingPeriod(text: string): string | null {
  const m = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*信用卡帳單/)
  return m ? `${m[1]}-${m[2].padStart(2, '0')}` : null
}

export const dbsParser: BillEmailParser = {
  bankCode: 'dbs',
  parseStatementDetails: text => extractSummary(text)?.details ?? null,

  parse(text) {
    const summary = extractSummary(text)
    const dueDate = summary?.dueDate ?? summary?.statementDate
    if (!summary || !dueDate) return null

    return {
      ...summary.details,
      amount: summary.amount,
      minimumPayment: summary.minimumPayment > 0 ? summary.minimumPayment : undefined,
      dueDate,
      billingPeriod: extractBillingPeriod(text) ?? deriveBillingPeriod(dueDate),
    }
  },
}
