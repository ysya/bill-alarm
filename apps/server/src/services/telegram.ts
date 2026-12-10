import type { Bill, Bank } from '../../generated/prisma/client.js'
import prisma from '@/prisma.js'
import { billDetailUrl, getSetting, KEYS } from './settings.js'
import { formatAmount } from '@bill-alarm/shared/format'
import { fundingRemaining } from '@bill-alarm/shared/types'
import { daysUntil, formatYMD } from '@bill-alarm/shared/date'

const API_BASE = 'https://api.telegram.org/bot'

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

async function getBotToken(): Promise<string | null> {
  return getSetting(KEYS.TELEGRAM_BOT_TOKEN)
}

async function sendRaw(token: string, chatId: string, text: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${API_BASE}${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    })
    if (!res.ok) {
      const err = await res.text()
      console.error(`[telegram] Send to ${chatId} failed: ${err}`)
      return { ok: false, error: err }
    }
    return { ok: true }
  } catch (e) {
    const err = (e as Error).message ?? String(e)
    console.error(`[telegram] Send to ${chatId} threw: ${err}`)
    return { ok: false, error: err }
  }
}

export async function sendMessage(chatId: string, text: string): Promise<boolean> {
  const token = await getBotToken()
  if (!token) {
    console.warn('[telegram] Bot token not configured, skipping message')
    return false
  }
  return (await sendRaw(token, chatId, text)).ok
}

export interface SendOutcome {
  ok: boolean
  error?: string
  unavailable?: boolean
}

/** Send to one user's bound chat. Unbound users fail gracefully — callers log, never throw. */
export async function sendToUser(userId: string, text: string): Promise<SendOutcome> {
  const token = await getBotToken()
  if (!token) {
    return { ok: false, unavailable: true, error: 'bot token not configured' }
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { telegramChatId: true } })
  if (!user?.telegramChatId) {
    return { ok: false, unavailable: true, error: '使用者未綁定 Telegram' }
  }
  return sendRaw(token, user.telegramChatId, text)
}

// --- Bot identity & updates (binding flow) ---

let cachedBotUsername: string | null = null

/** test-only */
export function _resetTelegramCaches(): void {
  cachedBotUsername = null
}

export async function getBotUsername(): Promise<string | null> {
  if (cachedBotUsername) return cachedBotUsername
  const token = await getBotToken()
  if (!token) return null
  try {
    const res = await fetch(`${API_BASE}${token}/getMe`)
    if (!res.ok) return null
    const body = await res.json() as { ok: boolean; result?: { username?: string } }
    cachedBotUsername = body.ok ? body.result?.username ?? null : null
    return cachedBotUsername
  } catch {
    return null
  }
}

export interface TgUpdate {
  update_id: number
  message?: { text?: string; chat: { id: number } }
}

/** No offset commit: family-scale volume, Telegram expires updates after 24h. */
export async function getUpdates(): Promise<TgUpdate[]> {
  const token = await getBotToken()
  if (!token) return []
  try {
    const res = await fetch(`${API_BASE}${token}/getUpdates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeout: 0, allowed_updates: ['message'] }),
    })
    if (!res.ok) return []
    const body = await res.json() as { ok: boolean; result?: TgUpdate[] }
    return body.ok ? body.result ?? [] : []
  } catch {
    return []
  }
}

export async function sendNewBillAlert(bill: Bill, bank: Bank, warning?: string): Promise<SendOutcome> {
  const days = daysUntil(bill.dueDate)
  const usedLlm = bill.parseSource === 'llm'

  const lines: string[] = [
    usedLlm ? '<b>📨 收到新帳單（AI 解析）</b>' : '<b>📨 收到新帳單</b>',
    '',
    `🏦 ${escapeHtml(bank.name)}`,
    `💰 應繳金額：${formatAmount(bill.amount)}`,
  ]
  if (bill.minimumPayment) lines.push(`📉 最低應繳：${formatAmount(bill.minimumPayment)}`)
  lines.push(`📅 截止日：${formatYMD(bill.dueDate)}`)
  lines.push(`⏰ 還有 ${days} 天`)

  if (warning) {
    lines.push('')
    lines.push(`⚠️ 解析結果異常（${escapeHtml(warning)}），請核對後再繳費。`)
  }

  if (usedLlm) {
    const link = billDetailUrl(await getSetting(KEYS.APP_BASE_URL), bill.id)
    if (link) {
      lines.push('')
      lines.push(`🤖 此次由 AI 解析，<a href="${escapeHtml(link)}">核對數值</a>。`)
    } else {
      lines.push('')
      lines.push('🤖 此次由 AI 解析，請到帳單詳情頁核對金額。')
    }
  }

  return sendToUser(bank.userId, lines.join('\n'))
}

export async function sendBillReminder(bill: Bill, bank: Bank): Promise<SendOutcome> {
  const days = daysUntil(bill.dueDate)
  const urgency = days <= 1 ? '🔴 緊急' : days <= 3 ? '🟡 注意' : '🔵 提醒'

  const text = [
    `<b>${urgency} 信用卡帳單提醒</b>`,
    '',
    `🏦 ${escapeHtml(bank.name)}`,
    `💰 應繳金額：${formatAmount(bill.amount)}`,
    `📅 截止日：${formatYMD(bill.dueDate)}`,
    bill.transferredAt
      ? `請確認扣款帳戶餘額，尚需備款 ${formatAmount(fundingRemaining(bill))}。`
      : days === 0 ? '⚠️ 今天是最後繳費日！' : `⏰ 還有 ${days} 天`,
  ].join('\n')

  return sendToUser(bank.userId, text)
}

export async function sendOverdueWarning(bill: Bill, bank: Bank): Promise<SendOutcome> {
  const text = [
    '<b>🔴 帳單逾期警告</b>',
    '',
    `🏦 ${escapeHtml(bank.name)}`,
    `💰 應繳金額：${formatAmount(bill.amount)}`,
    `📅 截止日：${formatYMD(bill.dueDate)}（已逾期）`,
    '',
    bill.transferredAt
      ? `帳單尚有 ${formatAmount(fundingRemaining(bill))} 未備款，請核對帳戶餘額與扣款紀錄。`
      : '⚠️ 請儘速繳款以避免延遲利息！',
  ].join('\n')

  return sendToUser(bank.userId, text)
}

export async function sendDebitConfirmationReminder(bill: Bill, bank: Bank): Promise<SendOutcome> {
  const link = billDetailUrl(await getSetting(KEYS.APP_BASE_URL), bill.id)
  const text = [
    '<b>🔔 請確認自動扣款</b>',
    '',
    `🏦 ${escapeHtml(bank.name)} ・ ${escapeHtml(bill.billingPeriod)}`,
    `💰 帳單金額：${formatAmount(bill.amount)}`,
    `📅 截止日：${formatYMD(bill.dueDate)}`,
    '',
    '已備足款項。請先核對銀行紀錄，看到扣款成功後再到帳單明細確認。',
    link ? `<a href="${escapeHtml(link)}">開啟帳單明細</a>` : `帳單明細：<code>/bills/${escapeHtml(bill.id)}</code>`,
  ].join('\n')
  return sendToUser(bank.userId, text)
}

/** Sent once per failing episode when a scheduled scan cannot use the mailbox. */
export async function sendMailboxFailureAlert(userId: string, opts: { auth: boolean; reason: string; settingsUrl?: string }): Promise<SendOutcome> {
  const lines = [
    '<b>⚠️ 信箱無法連線，帳單掃描已暫停</b>',
    '',
    opts.auth
      ? '信箱拒絕登入。若使用 Gmail App Password，修改 Google 密碼後所有 App Password 都會失效，請重新產生並到設定頁更新；若使用 Google 授權，請重新連結 Google 帳號。'
      : '排程掃描已連續失敗一段時間，新的帳單可能沒有被收進來。',
    '',
    `錯誤：<code>${escapeHtml(opts.reason.slice(0, 300))}</code>`,
  ]
  if (opts.settingsUrl) lines.push('', `<a href="${escapeHtml(opts.settingsUrl)}">前往信箱設定</a>`)
  return sendToUser(userId, lines.join('\n'))
}

export async function sendMailboxRecovered(userId: string): Promise<SendOutcome> {
  return sendToUser(userId, '<b>✅ 信箱已恢復連線</b>\n\n帳單掃描已恢復正常。建議到掃描紀錄確認中斷期間沒有漏掉的帳單。')
}

export async function sendTestMessage(chatId: string): Promise<boolean> {
  return sendMessage(chatId, '🔔 Bill Alarm 測試訊息\n\n連線成功！通知功能正常運作。')
}

export async function isConfigured(): Promise<boolean> {
  return !!(await getBotToken())
}
