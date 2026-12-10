import { describe, it, expect, vi, afterEach } from 'vitest'
import { setupTestDb } from './helpers/test-db.js'

setupTestDb()
process.env.LOG_LEVEL = 'silent'

// Capture the hourly scan job instead of letting node-cron schedule it.
const hourly: Array<() => Promise<void>> = []
vi.mock('node-cron', () => ({
  default: { schedule: (expr: string, fn: () => Promise<void>) => { if (expr === '0 * * * *') hourly.push(fn) } },
}))
const scanTimes: number[] = []
vi.mock('../email-parser.js', () => ({
  ScanInProgressError: class extends Error {},
  appendScanLogErrors: vi.fn(),
  runScanWithLog: vi.fn(async () => {
    scanTimes.push(Date.now())
    vi.setSystemTime(Date.now() + 40_000) // a real scan takes a while
    return { result: { scanned: 0, newBills: [], errors: [] }, scanLogId: 'log' }
  }),
}))

const { default: prisma } = await import('@/prisma.js')
const { setSetting, deleteSetting } = await import('../settings.js')
const { startScheduler, shouldScan } = await import('../scheduler.js')

afterEach(() => vi.useRealTimers())

async function simulate(intervalHours: number, hours: number): Promise<number[]> {
  scanTimes.length = 0
  await prisma.user.deleteMany()
  await prisma.user.create({ data: { username: 'u', passwordHash: 'x:y', role: 'member', imapUser: 'a@b', imapPassword: 'p' } })
  await deleteSetting('last_scan_at')
  await setSetting('scan_interval', String(intervalHours))
  vi.useFakeTimers({ toFake: ['Date'] })
  if (hourly.length === 0) startScheduler()
  // node-cron fires a few ms after the hour
  const start = new Date('2026-12-01T00:00:00.050Z').getTime()
  for (let h = 0; h < hours; h++) {
    vi.setSystemTime(start + h * 3_600_000 + (h % 3) * 7)
    await hourly[0]()
  }
  return scanTimes.map(t => Math.round((t - start) / 3_600_000))
}

describe('scheduled scan interval', () => {
  it('"every 1 hour" scans on every hourly tick (was every 2 hours)', async () => {
    const hoursRun = await simulate(1, 24)
    expect(hoursRun).toHaveLength(24)
  })

  it('"every 24 hours" scans at the same hour every day (was drifting an hour later each day)', async () => {
    expect(await simulate(24, 72)).toEqual([0, 24, 48])
  })

  it('"every 6 hours" scans four times a day', async () => {
    expect(await simulate(6, 24)).toEqual([0, 6, 12, 18])
  })

  it('does not scan early: a tick well before the interval is skipped', async () => {
    await setSetting('scan_interval', '6')
    await setSetting('last_scan_at', new Date('2026-12-01T00:00:00Z').toISOString())
    expect(await shouldScan(new Date('2026-12-01T05:00:00Z'))).toBe(false)
    expect(await shouldScan(new Date('2026-12-01T05:56:00Z'))).toBe(true)
  })
})
