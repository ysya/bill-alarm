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
})
