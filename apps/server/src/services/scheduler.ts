import cron from 'node-cron'
import { logger } from '@/index.js'
import prisma from '@/prisma.js'
import { runScanWithLog, appendScanLogErrors, ScanInProgressError } from './email-parser.js'
import { processNewBill, processReminders, processOverdueBills } from './notification.js'
import { getSetting, setSetting, KEYS } from './settings.js'

const DEFAULT_SCAN_INTERVAL = 24 // hours

// The hourly cron fires at :00 but never at exactly the same millisecond, and
// the previous run's timestamp lands a little after its own tick. Comparing the
// raw elapsed time against the interval therefore skipped every other due tick
// ("every 1 hour" scanned every 2 hours; "every 24 hours" drifted an hour a
// day). Allow a few minutes of slack so each due tick actually runs.
const TICK_SLACK_MS = 5 * 60 * 1000

export async function shouldScan(now: Date = new Date()): Promise<boolean> {
  const intervalStr = await getSetting(KEYS.SCAN_INTERVAL)
  const interval = intervalStr != null ? parseInt(intervalStr) : DEFAULT_SCAN_INTERVAL

  // 0 = disabled
  if (interval <= 0) {
    logger.debug('Auto scan disabled by user')
    return false
  }

  const lastStr = await getSetting(KEYS.LAST_SCAN_AT)
  if (!lastStr) return true

  const elapsed = now.getTime() - new Date(lastStr).getTime()
  const intervalMs = interval * 60 * 60 * 1000

  if (elapsed < intervalMs - TICK_SLACK_MS) {
    logger.debug({ hoursRemaining: ((intervalMs - elapsed) / 3600000).toFixed(1) }, 'Scan interval not reached, skipping')
    return false
  }

  return true
}

/** Users whose mailbox is configured and who are not deactivated. */
export async function listScannableUsers() {
  return prisma.user.findMany({
    where: {
      deletedAt: null,
      OR: [
        { mailboxProvider: 'imap', imapUser: { not: null }, imapPassword: { not: null } },
        { mailboxProvider: 'gmail-oauth', googleRefreshToken: { not: null } },
      ],
    },
    orderBy: { createdAt: 'asc' },
  })
}

export function startScheduler() {
  // Check every hour whether it's time to scan emails
  cron.schedule('0 * * * *', async () => {
    // Record the tick time, not the finish time: a long multi-user scan must
    // not push the next run back by its own duration.
    const tickAt = new Date()
    if (!(await shouldScan(tickAt))) return

    const users = await listScannableUsers()
    if (users.length === 0) return
    logger.info({ users: users.length }, 'Scanning emails for all configured users...')

    for (const user of users) {
      try {
        const { result, scanLogId } = await runScanWithLog('cron', user)
        logger.info({ user: user.username, scanned: result.scanned, newBills: result.newBills.length }, 'Email scan complete')

        const notifyErrors = []
        for (const { bill, bank, warning } of result.newBills) {
          try {
            await processNewBill(bill, bank, warning)
          } catch (e) {
            notifyErrors.push({
              stage: 'notification' as const,
              bank: bank.name,
              reason: `通知發送失敗：${(e as Error).message}`,
            })
          }
        }
        if (notifyErrors.length > 0) {
          await appendScanLogErrors(scanLogId, notifyErrors)
        }
        if (result.errors.length > 0 || notifyErrors.length > 0) {
          logger.warn({ user: user.username, errors: [...result.errors, ...notifyErrors] }, 'Email scan had errors')
        }
      } catch (err) {
        if (err instanceof ScanInProgressError) {
          // Benign: e.g. a manual scan is already running for this user.
          // Not an error — just skip this user for this cron tick.
          logger.info({ user: user.username }, 'Skipping cron scan: a scan is already in progress for this user')
          continue
        }
        // One user's mailbox failing must not stop the others.
        logger.error({ user: user.username, err }, 'Email scan failed for user')
      }
    }
    await setSetting(KEYS.LAST_SCAN_AT, tickAt.toISOString())
  }, { timezone: 'Asia/Taipei', noOverlap: true })

  // Process reminders every 15 minutes (honors each user's remindTime)
  cron.schedule('*/15 * * * *', async () => {
    logger.debug('Processing reminders...')
    try {
      await processReminders()
      await processOverdueBills()
      logger.info('Reminder processing complete')
    } catch (err) {
      logger.error(err, 'Reminder processing failed')
    }
  }, { timezone: 'Asia/Taipei', noOverlap: true })

  logger.info('Cron jobs started')
}
