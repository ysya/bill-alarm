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
