import type { BillEmailParser } from './types.js'
import { parseAmount, parseDate } from './utils.js'

const money = /-?(?:\d{1,3}(?:,\d{3})+|\d+)/.source
const summaryRow = new RegExp([
  /(\d{4})\/(\d{2})\/(\d{2}) (\d{4})\/(\d{2})\/(\d{2})/.source,
  /上期應繳總額 上期繳款金額(?:\(註\))? 退款及調整金額 本期新增金額/.source,
  `(${money}) - (${money}) - (${money}) \\+ (${money})`,
  '本期應繳總額 最低應繳金額 本期現金回饋 本月循環利率',
  // Include cashback and rate so a missing minimum cannot shift the row.
  `= (${money}) (${money}) ${money}`,
  /\d+(?:\.\d+)?%/.source,
].join(' '))

// MuPDF emits compatibility ideographs in CHB's headings and puts each
// operator and value on a separate line. Keep the signed amounts intact.
function extractSummary(text: string) {
  const match = text.normalize('NFKC').replace(/\s+/g, ' ').match(summaryRow)
  if (!match) return null
  const [, cy, cm, cd, dy, dm, dd, previous, paid, refunds, charges, total, minimum] = match
  const closingDate = parseDate(cy, cm, cd)
  const dueDate = parseDate(dy, dm, dd)
  if (!closingDate || !dueDate || dueDate < closingDate) return null

  const previousAmountDue = parseAmount(previous)
  const paymentsReceived = parseAmount(paid)
  const newCharges = parseAmount(charges)
  const amount = parseAmount(total)
  const minimumPayment = parseAmount(minimum)
  if (minimumPayment < 0 || previousAmountDue - paymentsReceived - parseAmount(refunds) + newCharges !== amount) return null

  return {
    details: { previousAmountDue, paymentsReceived, newCharges },
    amount,
    minimumPayment,
    dueDate,
    billingPeriod: closingDate.slice(0, 7),
  }
}

export const chbParser: BillEmailParser = {
  bankCode: 'chb',
  parseStatementDetails: text => extractSummary(text)?.details ?? null,
  parse(text) {
    const summary = extractSummary(text)
    if (!summary) return null
    const { details, ...bill } = summary
    return { ...details, ...bill }
  },
}
