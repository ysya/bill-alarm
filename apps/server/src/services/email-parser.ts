import { logger } from '@/index.js'
import prisma from '@/prisma.js'
import { getEmailProviderFor, type EmailProvider, type MailboxOwner, type SearchCriteria } from './email/index.js'
import { describeMailboxError } from './email/errors.js'
import { recordMailboxCheck, type MailboxCheck } from './mailbox-health.js'
import { matchesBankEmail } from './email/statement-body.js'
import { completedEmailIds, markEmailComplete, processStatementEmail } from './email/statement-message.js'
import { getSetting, KEYS } from './settings.js'
import { scanEvents } from './scan-events.js'
import type { Bill, Bank } from '../../generated/prisma/client.js'
import type { ScanError, ScanErrorStage, ScanItemStatus } from '@bill-alarm/shared/scan'

export type { ScanError }

export type ScanUser = { id: string } & MailboxOwner

export interface LoggedScanError extends ScanError {
  mailboxKey?: string
}

export interface RetryTarget {
  msgId: string
  mailboxKey: string
  bankId?: string
}

export function retryTargetFor(error: LoggedScanError): RetryTarget | undefined {
  if (!error.msgId || !/^(?:(?:gmail-all:)?[1-9]\d{0,9}|gmail-api:[0-9a-f]{1,32})$/i.test(error.msgId) || !error.mailboxKey) return
  if (!['email_fetch', 'pdf_password', 'pdf_extract', 'parse_failed', 'unexpected'].includes(error.stage)) return
  return { msgId: error.msgId, mailboxKey: error.mailboxKey, bankId: error.bankId }
}

export function publicScanError(error: LoggedScanError): ScanError {
  const { stage, reason, bank, bankId, msgId } = error
  return { stage, reason, bank, bankId, msgId, canRetry: !!retryTargetFor(error) }
}

export interface ScanResult {
  scanned: number
  newBills: Array<{ bill: Bill; bank: Bank; warning?: string }>
  errors: LoggedScanError[]
  skippedDocuments: number
  reviewCount?: number
  skipReason?: string
  /** Whether the mailbox itself was usable. Absent when no mailbox is configured. */
  mailbox?: MailboxCheck
}

export interface ScanCallbacks {
  /** Called once after Gmail search completes, with total messages to process. */
  onStart?: (total: number) => void
  /** Called after each email is processed (1-based idx). */
  onProgress?: (idx: number, total: number, bank: string | undefined, status: ScanItemStatus, reason?: string) => void
}

export async function scanAndProcessEmails(user: ScanUser, callbacks?: ScanCallbacks, retry?: RetryTarget): Promise<ScanResult> {
  const result: ScanResult = { scanned: 0, newBills: [], errors: [], skippedDocuments: 0, reviewCount: 0 }

  // Mailbox is the more fundamental prerequisite: check it before spending a
  // query on banks, and report it even when the user has no banks configured.
  let provider: EmailProvider | null
  try {
    provider = getEmailProviderFor(user)
  } catch (e) {
    // e.g. the password is encrypted but ENCRYPTION_KEY is gone
    const reason = `信箱設定無法使用：${(e as Error).message}`
    result.errors.push({ stage: 'email_search', reason })
    result.mailbox = { ok: false, auth: false, reason }
    callbacks?.onStart?.(0)
    return result
  }
  if (!provider) {
    result.errors.push({
      stage: 'email_search',
      reason: '信箱未設定（請至設定頁連結 Gmail 或填入 IMAP 帳密）',
    })
    callbacks?.onStart?.(0)
    return result
  }

  const banks = await prisma.bank.findMany({ where: { isActive: true, userId: user.id, id: retry?.bankId } })
  if (banks.length === 0) {
    if (retry) result.skipReason = '找不到已啟用的對應銀行'
    callbacks?.onStart?.(0)
    return result
  }

  try {
    return await provider.withSession(async (session) => {
      let messageRefs: { id: string }[]
      if (retry) {
        result.mailbox = { ok: true }
        if (session.mailboxKey !== retry.mailboxKey) {
          result.errors.push({ stage: 'email_fetch', reason: '信箱或資料夾識別已變更，無法確認原信件，請重新掃描信箱' })
          callbacks?.onStart?.(0)
          return result
        }
        messageRefs = [{ id: retry.msgId }]
      } else {
        const rangeDaysRaw = await getSetting(KEYS.SCAN_RANGE_DAYS)
        const criteria: SearchCriteria = {
          banks: banks.map(b => ({ from: b.emailSenderPattern.trim(), subject: b.emailSubjectPattern.trim() })),
          sinceDays: rangeDaysRaw ? Math.max(1, parseInt(rangeDaysRaw)) : 60,
        }
        logger.info({ bankCount: banks.length, sinceDays: criteria.sinceDays }, 'Email scan criteria')
        try {
          messageRefs = await session.search(criteria)
          result.mailbox = { ok: true }
        } catch (e) {
          const failure = describeMailboxError(e)
          const reason = failure.auth ? failure.reason : `郵件搜尋失敗：${(e as Error).message}`
          result.errors.push({ stage: 'email_search', reason })
          result.mailbox = { ok: false, auth: failure.auth, reason }
          callbacks?.onStart?.(0)
          return result
        }
      }

      result.scanned = messageRefs.length
      logger.info({ count: messageRefs.length }, 'Found emails to process')
      callbacks?.onStart?.(messageRefs.length)

      const completed = await completedEmailIds(banks.map(b => b.id), session.mailboxKey, messageRefs.map(m => m.id))
      for (let i = 0; i < messageRefs.length; i++) {
        const msgRef = messageRefs[i]
        const msgId = msgRef.id
        const idx = i + 1
        const total = messageRefs.length
        let progressBank = retry?.bankId ? banks[0].name : undefined
        let bankId = retry?.bankId
        let progressStatus: ScanItemStatus = 'skipped'
        let progressReason: string | undefined
        const recordError = (stage: ScanErrorStage, reason: string) => {
          result.errors.push({ stage, reason, msgId, bank: progressBank, bankId, mailboxKey: session.mailboxKey })
          progressStatus = 'error'
          progressReason = reason
        }
        try {
          if (completed.has(msgId)) {
            progressReason = '此信件已處理過'
            continue
          }
          let email
          try {
            email = await session.fetch(msgRef)
          } catch (e) {
            recordError('email_fetch', `取信失敗：${(e as Error).message}`)
            continue
          }
          if (!email) {
            recordError('email_fetch', '讀取不到原信件，請確認信件是否已移動或刪除')
            continue
          }

          const bank = banks.find(b => matchesBankEmail(email, b))
          if (!bank) {
            progressReason = '無對應銀行'
            continue
          }
          progressBank = bank.name
          bankId = bank.id
          progressStatus = 'matched'

          const processed = await processStatementEmail(bank, email, session.mailboxKey)
          result.reviewCount = (result.reviewCount ?? 0) + processed.reviewCount
          result.newBills.push(...processed.bills.map(bill => ({ bill, bank })))
          result.skippedDocuments += processed.skippedDocuments
          const importedOrQueued = processed.bills.length > 0 || processed.reviewCount > 0
          if (processed.bills.length) progressStatus = 'success'
          else if (processed.skippedDocuments && !importedOrQueued) progressStatus = 'skipped'
          for (const issue of processed.issues) recordError(issue.stage, issue.reason)
          if (!processed.issues.length) progressReason = processed.reason
          else if (importedOrQueued) {
            progressStatus = 'partial'
            progressReason = `${processed.reason}，${processed.issues[0].reason}`
          }
          if (processed.complete && session.mailboxKey) await markEmailComplete(bank.id, session.mailboxKey, msgId)
        } catch (e) {
          const msg = (e as Error).message ?? String(e)
          logger.error({ msgId, error: msg }, 'Failed to process email')
          recordError('unexpected', msg)
        } finally {
          if (retry && result.errors.length === 0 && result.newBills.length === 0) result.skipReason = progressReason
          callbacks?.onProgress?.(idx, total, progressBank, progressStatus, progressReason)
        }
      }

      return result
    })
  } catch (e) {
    const failure = describeMailboxError(e)
    result.errors.push({ stage: 'email_search', reason: failure.reason })
    result.mailbox = { ok: false, ...failure }
    callbacks?.onStart?.(0)
    return result
  }
}

export interface RecordedScan {
  result: ScanResult
  scanLogId: string
}

/** Thrown by `runScanWithLog` when the same user already has a scan in flight. */
export class ScanInProgressError extends Error {
  constructor(userId: string) {
    super(`Scan already in progress for user ${userId}`)
    this.name = 'ScanInProgressError'
  }
}

/**
 * Per-user mutex: userIds with a scan currently in flight. Prevents a manual
 * trigger from racing the hourly cron (or a double-click) into processing the
 * same mailbox twice concurrently. Different users never block each other.
 */
const scanning = new Set<string>()

/**
 * Run a scan and persist a ScanLog row capturing counts + structured errors.
 * Caller is responsible for any post-scan side effects (notifications),
 * which can be appended via `appendScanLogErrors`.
 *
 * Throws `ScanInProgressError` (before any ScanLog row is created) if this
 * user already has a scan running.
 */
export async function runScanWithLog(request: 'manual' | 'cron' | RetryTarget, user: ScanUser): Promise<RecordedScan> {
  if (scanning.has(user.id)) {
    throw new ScanInProgressError(user.id)
  }
  scanning.add(user.id)
  try {
    const trigger = typeof request === 'string' ? request : 'retry'
    const log = await prisma.scanLog.create({
      data: { trigger, startedAt: new Date(), userId: user.id },
    })

    let result: ScanResult = { scanned: 0, newBills: [], errors: [], skippedDocuments: 0 }
    let fatal: string | null = null
    try {
      result = await scanAndProcessEmails(user, {
        onStart: (total) => {
          scanEvents.emitEvent({ type: 'start', userId: user.id, scanLogId: log.id, total, trigger })
        },
        onProgress: (idx, total, bank, status, reason) => {
          scanEvents.emitEvent({ type: 'progress', userId: user.id, scanLogId: log.id, idx, total, bank, status, reason })
        },
      }, typeof request === 'string' ? undefined : request)
    } catch (e) {
      fatal = (e as Error).message ?? String(e)
      logger.error({ error: fatal }, 'Scan crashed unexpectedly')
    }

    await prisma.scanLog.update({
      where: { id: log.id },
      data: {
        finishedAt: new Date(),
        scanned: result.scanned,
        newBillsCount: result.newBills.length,
        errorCount: result.errors.length + (fatal ? 1 : 0),
        errors: result.errors.length > 0 ? JSON.stringify(result.errors) : null,
        fatalError: fatal,
      },
    })

    if (fatal) {
      // Surface as a structured error so callers see the same shape.
      result.errors.push({ stage: 'unexpected', reason: fatal })
    }

    if (result.mailbox) {
      try {
        await recordMailboxCheck(user.id, result.mailbox, { scheduled: trigger === 'cron' })
      } catch (e) {
        // Health bookkeeping must never turn a finished scan into a failure.
        logger.error({ error: (e as Error).message }, 'Failed to record mailbox health')
      }
    }

    scanEvents.emitEvent({
      type: 'complete',
      userId: user.id,
      scanLogId: log.id,
      scanned: result.scanned,
      newBills: result.newBills.length,
      errorCount: result.errors.length,
    })

    return { result, scanLogId: log.id }
  } finally {
    scanning.delete(user.id)
  }
}

/**
 * Append additional structured errors (e.g. notification failures) to an existing
 * ScanLog row. Merges with existing errors and updates errorCount.
 */
export async function appendScanLogErrors(scanLogId: string, extra: ScanError[]): Promise<void> {
  if (extra.length === 0) return
  const log = await prisma.scanLog.findUnique({ where: { id: scanLogId } })
  if (!log) return
  const existing: ScanError[] = log.errors ? JSON.parse(log.errors) : []
  const merged = [...existing, ...extra]
  await prisma.scanLog.update({
    where: { id: scanLogId },
    data: {
      errors: JSON.stringify(merged),
      errorCount: merged.length + (log.fatalError ? 1 : 0),
    },
  })
}
