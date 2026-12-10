import type { MailboxHealthDTO } from '@bill-alarm/shared/types'
import { logger } from '@/index.js'
import prisma from '@/prisma.js'
import type { MailboxFailure } from './email/errors.js'
import { appPageUrl, getSetting, KEYS } from './settings.js'
import { sendMailboxFailureAlert, sendMailboxRecovered } from './telegram.js'

export type MailboxCheck = { ok: true } | ({ ok: false } & MailboxFailure)

/** A rejected login is alerted on the first scheduled failure. Anything else
 *  (DNS, timeouts, Gmail hiccups) must persist this long before we alert, so a
 *  single flaky run doesn't page anyone. */
export const TRANSIENT_ALERT_AFTER_MS = 12 * 60 * 60 * 1000

/**
 * Record the outcome of a scan's mailbox access on the user row and, for
 * scheduled scans, send at most one Telegram alert per failing episode (and a
 * recovery note once it works again). Without this, a revoked App Password
 * only showed up in the scan log while the dashboard kept saying "no unpaid
 * bills" — the one failure a bill reminder must never hide.
 */
export async function recordMailboxCheck(
  userId: string,
  check: MailboxCheck,
  opts: { scheduled: boolean; now?: Date },
): Promise<void> {
  const now = opts.now ?? new Date()
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { mailboxFailingSince: true, mailboxAlertedAt: true, deletedAt: true },
  })
  if (!user) return

  if (check.ok) {
    await prisma.user.update({
      where: { id: userId },
      data: { mailboxFailingSince: null, mailboxLastError: null, mailboxAuthFailed: false, mailboxAlertedAt: null, mailboxLastOkAt: now },
    })
    if (user.mailboxAlertedAt && !user.deletedAt) await sendMailboxRecovered(userId)
    return
  }

  const failingSince = user.mailboxFailingSince ?? now
  await prisma.user.update({
    where: { id: userId },
    data: { mailboxFailingSince: failingSince, mailboxLastError: check.reason, mailboxAuthFailed: check.auth },
  })

  if (!opts.scheduled || user.mailboxAlertedAt || user.deletedAt) return
  const due = check.auth || now.getTime() - failingSince.getTime() >= TRANSIENT_ALERT_AFTER_MS
  if (!due) return

  const settingsUrl = appPageUrl(await getSetting(KEYS.APP_BASE_URL), '/settings')
  const r = await sendMailboxFailureAlert(userId, { auth: check.auth, reason: check.reason, settingsUrl })
  // Only a delivered alert closes the episode; a failed send retries on the
  // next scheduled scan. Users without Telegram still get the dashboard banner.
  if (r.ok) {
    await prisma.user.update({ where: { id: userId }, data: { mailboxAlertedAt: now } })
  } else if (!r.unavailable) {
    logger.warn({ error: r.error }, 'Mailbox failure alert could not be delivered')
  }
}

/** Fields to clear when the user saves new mailbox credentials. */
export const RESET_MAILBOX_HEALTH = {
  mailboxFailingSince: null,
  mailboxLastError: null,
  mailboxAuthFailed: false,
  mailboxAlertedAt: null,
} as const

export function mailboxHealthOf(u: {
  mailboxFailingSince: Date | null
  mailboxLastError: string | null
  mailboxAuthFailed: boolean
  mailboxLastOkAt: Date | null
}): MailboxHealthDTO {
  return {
    failingSince: u.mailboxFailingSince?.toISOString() ?? null,
    lastError: u.mailboxLastError,
    authFailed: u.mailboxAuthFailed,
    lastOkAt: u.mailboxLastOkAt?.toISOString() ?? null,
  }
}
