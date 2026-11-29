import type { BillEmailParser } from './types.js'
import { parseAmount, parseDate, extractBillingPeriod, deriveBillingPeriod } from './utils.js'

/** The TWD summary lists previous due, payments, charges, interest, fees, total and minimum in order. */
function extractSummary(text: string) {
  const row = text.match(/臺幣\s+((?:-?\d[\d,]*\s+){6}-?\d[\d,]*)(?=\s|$)/)
  if (!row) return null
  const [previousAmountDue, paymentsReceived, newCharges, revolvingInterest, lateFees, amount, minimum] = row[1].split(/\s+/).map(parseAmount)
  return {
    details: { previousAmountDue, paymentsReceived, newCharges, revolvingInterest, lateFees },
    amount,
    minimumPayment: minimum > 0 ? minimum : undefined,
  }
}

export const sinopacParser: BillEmailParser = {
  bankCode: 'sinopac',
  parseStatementDetails: text => extractSummary(text)?.details ?? null,

  parse(text) {
    const summary = extractSummary(text)
    const date = text.match(/繳款截止日\s*(\d{4})\/(\d{2})\/(\d{2})/)
    const dueDate = date && parseDate(date[1], date[2], date[3])
    if (!summary || !dueDate) return null

    return {
      ...summary.details,
      amount: summary.amount,
      minimumPayment: summary.minimumPayment,
      dueDate,
      billingPeriod: extractBillingPeriod(text) ?? deriveBillingPeriod(dueDate),
    }
  },
}
