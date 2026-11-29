import type { ParsedBill, StatementDetails } from '@bill-alarm/shared/types'

export interface BillEmailParser {
  bankCode: string
  parse(text: string): ParsedBill | null
  parseStatementDetails?(text: string): StatementDetails | null
}

export type { ParsedBill }
