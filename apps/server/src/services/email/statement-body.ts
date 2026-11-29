import type { ParsedBill } from '@bill-alarm/shared/types'
import { ymdFromParts } from '@bill-alarm/shared/date'
import type { EmailMessage } from './types.js'

export function matchesBankEmail(email: EmailMessage, bank: { emailSenderPattern: string; emailSubjectPattern: string }): boolean {
  const address = email.fromAddress.toLowerCase()
  const pattern = bank.emailSenderPattern.trim().toLowerCase()
  const subject = bank.emailSubjectPattern.trim().toLowerCase()
  if (!address.includes('@') || !pattern || !subject || !email.subject.toLowerCase().includes(subject)) return false
  if (pattern.includes('@') && !pattern.startsWith('@') && !pattern.endsWith('@')) return address === pattern
  const domain = pattern.replace(/^@/, '')
  if (domain.includes('.')) {
    const host = address.slice(address.lastIndexOf('@') + 1)
    return host === domain || host.endsWith(`.${domain}`)
  }
  return address.includes(pattern)
}

// Emails may use different text and HTML alternatives. Extract only known field
// values; neither the markup nor the URLs are rendered or saved.
const MAX_BODY_LENGTH = 150_000
const url = /https?:\/\/[^\s<>"\]]+/gi
const statementAction = /(?:查閱|查詢|查看|開啟|下載|瀏覽|檢視|點閱|閱讀|閱覽).{0,18}(?:帳單|對帳單|明細)|(?:帳單|對帳單).{0,16}(?:連結|查閱|下載|查詢)|(?:view|download|open)\s+(?:your\s+)?(?:e-?)?statement/i
const money = '[：:\\s]*(?:(?:NT\\$|TWD|NTD|新[臺台]幣|[臺台]幣|\\$)\\s*)?(-?(?:\\d{1,3}(?:,\\d{3})+|\\d+))(?![\\d,.%])'

function readAmount(text: string, label: string): number | undefined {
  const values = [...text.matchAll(new RegExp(label + money, 'gi'))]
    .map(match => Number(match[1].replaceAll(',', '')))
  const unique = new Set(values)
  if (unique.size !== 1 || !Number.isSafeInteger(values[0]) || Math.abs(values[0]) > 2_147_483_647) return
  return values[0]
}

function readPeriod(text: string): string | undefined {
  const match = /(?:帳單(?:年?月份?|期間|期別)|帳期|(?:billing|statement) (?:period|month))[：:\s]*(\d{3,4})[年./-]\s*(\d{1,2})(?!\d)|(?<!\d)(\d{3,4})\s*年\s*(\d{1,2})\s*月(?:份)?\s*(?:信用卡|電子帳單|帳單|對帳單)/i.exec(text)
  if (!match) return
  return ymdFromParts(match[1] ?? match[3], match[2] ?? match[4], '1')?.slice(0, 7)
}

function visibleText(html: string): string {
  return html.replace(/<[^<>]*>/g, ' ').replace(/&(?:nbsp|#160|#xa0);/gi, ' ')
}

function htmlHasStatementLink(html: string): boolean {
  for (const anchor of html.matchAll(/<a\s+([^<>]+)>([\s\S]*?)<\/a\s*>/gi)) {
    if (!/(?:^|\s)href\s*=\s*["']?https?:\/\//i.test(anchor[1])) continue
    const label = visibleText(anchor[2]).trim()
    if (statementAction.test(label) || /^(?:行動|電子|線上|網頁|本期|信用卡|我的)+帳單$/.test(label)) return true
    if (/^(?:這裡|此處|點此|按此|點我|click here)$/i.test(label)) {
      const previous = visibleText(html.slice(Math.max(0, anchor.index - 180), anchor.index))
      if (statementAction.test(previous.slice(-80))) return true
    }
  }
  return false
}

export function readStatementBody(email: EmailMessage): { kind: 'link' | 'body'; parsed: Partial<ParsedBill> } | null {
  const plain = email.text.slice(0, MAX_BODY_LENGTH)
  const html = email.html.slice(0, MAX_BODY_LENGTH)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
  const text = [plain.replace(url, ' '), visibleText(html).replace(url, ' ')].join('\n').normalize('NFKC')
  const parsed: Partial<ParsedBill> = {}
  const amount = readAmount(text, '(?:本期(?:累計)?應繳(?:總金額|總額|金額)?|(?:^|[\\n\\r])\\s*應繳(?:金額|總額)|total amount due|statement balance)')
  const minimum = readAmount(text, '(?:(?:本期)?最低應繳(?:金額|總額)?|minimum payment(?: due)?)')
  const dates = [...text.matchAll(/(?:繳[款費]截止日期?|繳[款費]期限|繳款到期日|最後繳款日|payment due date)[：:\s]*(\d{3,4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})(?!\d)/gi)]
    .map(match => ymdFromParts(match[1], match[2], match[3]))
  const dueDate = new Set(dates).size === 1 ? dates[0] : undefined
  const billingPeriod = readPeriod(email.subject) ?? readPeriod(text)
  if (amount !== undefined) parsed.amount = amount
  if (minimum !== undefined && minimum >= 0) parsed.minimumPayment = minimum
  if (dueDate) parsed.dueDate = dueDate
  if (billingPeriod) parsed.billingPeriod = billingPeriod
  if (amount !== undefined || parsed.minimumPayment !== undefined || dueDate) return { kind: 'body', parsed }

  const hasStatementLink = htmlHasStatementLink(html) || [...plain.matchAll(url)].some(match => {
    const before = plain.slice(Math.max(0, match.index - 100), match.index)
    return statementAction.test(before.trimEnd().split(/\n\s*\n/).at(-1) ?? '')
  })
  return hasStatementLink ? { kind: 'link', parsed } : null
}
