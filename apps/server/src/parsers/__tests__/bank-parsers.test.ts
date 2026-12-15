import { statementDetailsFrom } from '@bill-alarm/shared/types'
import { describe, it, expect } from 'vitest'
import { getHardcodedParser, listParserCodes } from '../registry.js'
import { FIXTURES } from './fixtures.js'

describe('hardcoded bank parsers', () => {
  for (const code of listParserCodes()) {
    it(`${code} parses its fixture`, () => {
      const fixture = FIXTURES[code]
      expect(fixture, `missing fixture for ${code} — add one to fixtures.ts`).toBeDefined()
      const bill = getHardcodedParser(code)!.parse(fixture.text)
      expect(bill).not.toBeNull()
      expect(bill).toMatchObject(fixture.expected)
      expect(statementDetailsFrom(bill)).toEqual(statementDetailsFrom(fixture.expected))
    })
  }

  it('distinguishes zero and signed amounts from unavailable fields', () => {
    const text = '您的繳款截止日2026/04/08\n臺幣 -40 0 -10 0 0 -50 0'
    expect(statementDetailsFrom(getHardcodedParser('sinopac')!.parse(text))).toEqual({
      previousAmountDue: -40, paymentsReceived: 0, newCharges: -10, revolvingInterest: 0, lateFees: 0,
    })
  })

  it('omits HSBC details when the detailed table is interrupted or only the fallback total is present', () => {
    const parser = getHardcodedParser('hsbc_tw')!
    const text = FIXTURES.hsbc_tw.text.replace('8,000', '8,000\nother section')
    expect(parser.parse(text)?.amount).toBe(33000)
    expect(statementDetailsFrom(parser.parse(text))).toEqual({})
    expect(parser.parseStatementDetails?.('2026/04/15\n33,000\n2026\n04\n15\n,')).toBeNull()
  })

  it('preserves a CHB credit balance and a printed zero minimum', () => {
    const text = FIXTURES.chb.text.normalize('NFKC')
      .replace('5,000\n-\n4,000\n-\n200\n+\n12,000', '500\n-\n500\n-\n200\n+\n0')
      .replace('12,800\n1,280', '-200\n0')
    expect(getHardcodedParser('chb')?.parse(text)).toEqual({
      previousAmountDue: 500, paymentsReceived: 500, newCharges: 0,
      amount: -200, minimumPayment: 0, dueDate: '2026-01-15', billingPeriod: '2025-12',
    })
  })

  it('rejects CHB account summaries, impossible dates and incomplete payment rows', () => {
    const parser = getHardcodedParser('chb')!
    expect(parser.parse('彰化銀行 綜合對帳單\n活期存款\n2025/12/30\n2026/01/15\n12,800')).toBeNull()
    expect(parser.parse(FIXTURES.chb.text.replace('2026/01/15', '2026/02/30'))).toBeNull()
    expect(parser.parse(FIXTURES.chb.text.replace('1,280\n', ''))).toBeNull()
    expect(parser.parse(FIXTURES.chb.text.replace('1,280', '1,2,80'))).toBeNull()
    expect(parser.parse(FIXTURES.chb.text.replace('12,800', '10,800'))).toBeNull()
  })

  it('keeps a negative CHB opening balance when enriching a template result', () => {
    const text = FIXTURES.chb.text.replace('5,000', '-500').replace('12,800', '7,300')
    expect(getHardcodedParser('chb')?.parseStatementDetails?.(text)).toEqual({
      previousAmountDue: -500, paymentsReceived: 4000, newCharges: 12000,
    })
  })

  it('records a DBS overpayment statement as no-payment on its statement date', () => {
    const text = FIXTURES.dbs.text
      .replace('2026/04/13', '無需繳款')
      .replace('5,000\n4,000\n12,000\n13,000\n1,300', '1,000\n3,000\n0\n-2,000〈溢繳〉\n0')
    expect(getHardcodedParser('dbs')!.parse(text)).toEqual({
      previousAmountDue: 1000, paymentsAndAdjustments: 3000, newCharges: 0,
      amount: -2000, minimumPayment: undefined, dueDate: '2026-03-26', billingPeriod: '2026-03',
    })
  })
})
