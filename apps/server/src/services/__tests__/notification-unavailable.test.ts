import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setupTestDb } from './helpers/test-db.js'
import { todayYMD, addDaysYMD } from '@bill-alarm/shared/date'
import { BillStatus } from '@bill-alarm/shared/types'

setupTestDb()
process.env.LOG_LEVEL = 'silent'
delete process.env.TELEGRAM_BOT_TOKEN

const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
vi.stubGlobal('fetch', fetchMock)

const { default: prisma } = await import('@/prisma.js')
const { setSetting, KEYS } = await import('../settings.js')
const { processReminders, processOverdueBills } = await import('../notification.js')

const base = new Date()
const at = (h: number, m: number) => { const d = new Date(base); d.setHours(h, m, 0, 0); return d }

async function seed() {
  const user = await prisma.user.create({ data: { username: 'ics-only', passwordHash: 'x:y', role: 'member' } })
  const bank = await prisma.bank.create({ data: { name: 'b', emailSenderPattern: 'x@x', emailSubjectPattern: 'b', userId: user.id } })
  await prisma.bill.create({ data: { bankId: bank.id, billingPeriod: 'p1', amount: 100, dueDate: addDaysYMD(todayYMD(base), -1), status: BillStatus.PENDING } })
  await prisma.bill.create({ data: { bankId: bank.id, billingPeriod: 'p2', amount: 100, dueDate: addDaysYMD(todayYMD(base), 3), status: BillStatus.PENDING } })
  return user
}

async function tickEvery15MinutesFrom9(hours: number) {
  for (let m = 0; m < hours * 60; m += 15) {
    const t = at(9 + Math.floor(m / 60), m % 60)
    await processReminders(t)
    await processOverdueBills(t)
  }
}

beforeEach(async () => {
  fetchMock.mockClear()
  await prisma.notificationLog.deleteMany()
  await prisma.bill.deleteMany()
  await prisma.bank.deleteMany()
  await prisma.user.deleteMany()
  await prisma.setting.deleteMany()
})

describe('users who cannot receive Telegram', () => {
  it('no bot token: one failed row per bill and message per day (was one every 15 minutes)', async () => {
    await seed()
    await tickEvery15MinutesFrom9(12)
    const rows = await prisma.notificationLog.findMany({ select: { message: true, success: true } })
    expect(rows).toHaveLength(2)
    expect(rows).toEqual(expect.arrayContaining([
      { message: '到期提醒 D-3', success: false },
      { message: '逾期警告', success: false },
    ]))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('bot configured but user not bound: same, and binding later in the day still delivers today', async () => {
    await setSetting(KEYS.TELEGRAM_BOT_TOKEN, 'tok')
    const user = await seed()
    await tickEvery15MinutesFrom9(2)
    expect(await prisma.notificationLog.count({ where: { success: false } })).toBe(2)

    await prisma.user.update({ where: { id: user.id }, data: { telegramChatId: '42' } })
    await processReminders(at(11, 15))
    await processOverdueBills(at(11, 15))
    const rows = await prisma.notificationLog.findMany({ where: { success: true }, select: { message: true } })
    expect(rows).toEqual(expect.arrayContaining([{ message: '到期提醒 D-3' }, { message: '逾期警告' }]))
    expect(rows).toHaveLength(2)
  })
})
