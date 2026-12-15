// Synthetic, de-identified characterization fixtures for the hardcoded bank
// parsers. Every value is fake: ROC year 115 (= AD 2026), obviously-round
// amounts, no card numbers / names / addresses. Each `text` is hand-built to
// hit its parser's FIRST-priority regex (see per-bank notes), and each
// `expected` was locked only after running the parser and hand-verifying that
// the extracted amount is 本期應繳總額 (not min / not previous balance), the
// dueDate is 繳款截止日, and billingPeriod is the statement month.
//
// This is a characterization suite: it pins CURRENT parser behavior. See
// task-13-report.md for the two findings originally recorded here, and
// task-b15-report.md for how Plan A Task 15 landed them: the esun amount
// regex had a real off-by-one (fixed — see the esun fixture below, which now
// uses distinct previous-balance/new-charges/total values so it fails if the
// wrong table field is captured); the yuanta negative-amount note was a
// stale comment only (code already preserved sign — no behavior change).

import type { StatementDetails } from '@bill-alarm/shared/types'

export interface ParserFixture {
  text: string
  expected: StatementDetails & {
    amount: number
    dueDate: string
    minimumPayment?: number
    billingPeriod?: string
  }
}

export const FIXTURES: Record<string, ParserFixture> = {
  // 玉山: amount regex 1 (本期應繳總金額…\nTWD A B C D — captures 3rd field,
  // 本期應繳總額; see esun.ts header comment). Fixture uses 4 DISTINCT numbers
  // (前期餘額 5,000 ≠ 本期新增 64,988 ≠ 應繳總額 69,988 ≠ 最低應繳 6,999) so the
  // test fails if the parser grabs the wrong field — pre-fix code captured
  // the 2nd field (64,988) instead of the 3rd (69,988). dueDate regex 1 (two
  // consecutive `N 元` lines then a ROC date), min regex 1 (4th field of the
  // TWD row), billingPeriod via 「115年02月…信用卡」.
  esun: {
    text: [
      '115年02月 信用卡帳單',
      '本期應繳總金額 本期最低應繳金額',
      'TWD 5,000 64,988 69,988 6,999',
      '69,988 元',
      '6,999 元',
      '115/04/13',
    ].join('\n'),
    expected: { newCharges: 64988, amount: 69988, dueDate: '2026-04-13', minimumPayment: 6999, billingPeriod: '2026-02' },
  },

  // 元大: single header+values pair. amount = 3rd value (本期應繳總額),
  // min = 4th value (本期最低應繳金額), dueDate = 5th value (繳款截止日).
  // Positive values used on purpose (see report: parseAmount does NOT abs).
  yuanta: {
    text: [
      '115年02月信用卡消費明細表',
      '前期帳單總額 已繳款(含回饋/調整) 本期應繳總額 本期最低應繳金額 繳款截止日',
      '7,200 5,100 45,000 4,500 115/03/26',
    ].join('\n'),
    expected: { previousAmountDue: 7200, paymentsAndAdjustments: 5100, amount: 45000, dueDate: '2026-03-26', minimumPayment: 4500, billingPeriod: '2026-02' },
  },

  // 中國信託: 表頭 block. 帳期(115/03) then 截止日(115/04/08) then
  // 應繳金額 / 最低應繳 / 額度 on their own lines. amount regex 1,
  // dueDate regex 1, min regex 1, billingPeriod from 「115/03」.
  ctbc: {
    text: [
      '115/03',
      '115/04/08',
      '7,833',
      '1,000',
      '500,000',
      '本期消費明細',
    ].join('\n'),
    expected: { amount: 7833, dueDate: '2026-04-08', minimumPayment: 1000, billingPeriod: '2026-03' },
  },

  // 台新: tab-separated key/value. amount regex 1 (=本期累計應繳金額),
  // dueDate (繳款截止日), min (本期最低應繳金額), billingPeriod 「115年 03月…信用卡」.
  taishin: {
    text: [
      '帳期：115年 03月 信用卡電子帳單',
      '繳款截止日\t115/04/13',
      '=本期累計應繳金額\t1,350',
      '本期最低應繳金額\t1,000',
    ].join('\n'),
    expected: { amount: 1350, dueDate: '2026-04-13', minimumPayment: 1000, billingPeriod: '2026-03' },
  },

  // 永豐: 西元 dates. 臺幣 row has 7 numeric columns; amount = 6th
  // (本期應繳總金額), min = 7th (最低應繳). dueDate from 「繳款截止日2026/04/08」,
  // billingPeriod from 「2026年3月…信用卡」 (4-digit-year branch).
  sinopac: {
    text: [
      '2026年3月 信用卡電子帳單',
      '您的繳款截止日2026/04/08',
      '臺幣 6,500 5,900 11,420 20 300 12,340 1,234',
    ].join('\n'),
    expected: {
      previousAmountDue: 6500, paymentsReceived: 5900, newCharges: 11420, revolvingInterest: 20, lateFees: 300,
      amount: 12340, dueDate: '2026-04-08', minimumPayment: 1234, billingPeriod: '2026-03',
    },
  },

  // 聯邦: title line ends 「消費帳單：」; next line is「應繳總金額 最低應繳金額」;
  // then the ROC 繳款截止日. billingPeriod is always deriveBillingPeriod(due).
  ubot: {
    text: [
      '以下為您03月份之信用卡消費帳單：',
      '8,888 800',
      '115/04/03',
      '115/03/20',
    ].join('\n'),
    expected: { amount: 8888, dueDate: '2026-04-03', minimumPayment: 800, billingPeriod: '2026-03' },
  },

  // 國泰世華: 帳期 same month as 截止日 (must NOT derive). Two consecutive ROC
  // dates = 結帳日 then 繳款截止日 (captures the 2nd); 應繳金額 then 最低應繳;
  // amount from 「本期應繳總額 N」; billingPeriod from 「信用卡帳單 115年03月」.
  cathay: {
    text: [
      '信用卡帳單 115年03月',
      '115/03/02',
      '115/03/18',
      '2,580',
      '258',
      '本期應繳總額 2,580',
    ].join('\n'),
    expected: { amount: 2580, dueDate: '2026-03-18', minimumPayment: 258, billingPeriod: '2026-03' },
  },

  // 滙豐: labels are images, only bare numbers survive extraction. First
  // YYYY/MM/DD = 繳費截止日; after the interest-rate「%」the first 6 numbers are
  // prev/paid/net/new/total/min → amount = 5th, min = 6th. billingPeriod =
  // due month (HSBC 帳期與截止日同月). No 16-digit card number in fixture.
  hsbc_tw: {
    text: [
      '2026/04/15',
      '09.680%',
      '9,000',
      '8,000',
      '1,000',
      '32,000',
      '33,000',
      '3,300',
    ].join('\n'),
    expected: {
      previousAmountDue: 9000, paymentsReceived: 8000, newCharges: 32000,
      amount: 33000, dueDate: '2026-04-15', minimumPayment: 3300, billingPeriod: '2026-04',
    },
  },

  // CHB uses compatibility ideographs and prints the arithmetic operators on separate lines.
  chb: {
    text: [
      '2025年12月　　　信用卡帳單',
      '結帳日', '繳款截止日',
      '自動扣款說明', '請於繳款截止日前存入款項',
      '2025/12/30', '2026/01/15', '',
      '上期應繳總額', '上期繳款金額(註)', '退款及調整金額', '本期新增金額', '',
      '5,000', '-', '4,000', '-', '200', '+', '12,000',
      '本期應繳總額', '最低應繳金額', '本期現金回饋', '本月循環利率', '',
      '=', '12,800', '1,280', '200', '8.50%',
      '信用額度', '預借現金額度', '100,000', '10,000',
    ].join('\n'),
    expected: {
      previousAmountDue: 5000, paymentsReceived: 4000, newCharges: 12000,
      amount: 12800, dueDate: '2026-01-15', minimumPayment: 1280, billingPeriod: '2025-12',
    },
  },

  // 星展: 帳務明細 labels are images; values follow one per line —
  // 結帳日, 繳款截止日, 信用額度, 預借現金額度, 帳單週期 (2 lines), 循環利率,
  // then 上期應繳 / 繳款及調整 / 本期新增 / 本期應繳總額 / 最低應繳.
  // billingPeriod from 「YYYY年MM月信用卡帳單」.
  dbs: {
    text: [
      '2026年03月信用卡帳單',
      '帳務明細 ________',
      '2026/03/26',
      '2026/04/13',
      '100,000',
      '10,000/100,000',
      '2026/02/27',
      '- 2026/03/26',
      '9.99%至2026/05',
      '5,000',
      '4,000',
      '12,000',
      '13,000',
      '1,300',
    ].join('\n'),
    expected: {
      previousAmountDue: 5000, paymentsAndAdjustments: 4000, newCharges: 12000,
      amount: 13000, dueDate: '2026-04-13', minimumPayment: 1300, billingPeriod: '2026-03',
    },
  },
}
