import type { ParsedBill } from './types.js'

export type BillImportKind = 'link' | 'body' | 'pdf' | 'revision'
export type BillImportStatus = 'pending' | 'confirmed' | 'dismissed'

export interface BillImportDTO {
  id: string
  bankId: string
  bankName: string
  kind: BillImportKind
  status: BillImportStatus
  version: number
  warning: string | null
  subject: string | null
  receivedAt: string | null
  parsed: Partial<ParsedBill> | null
  existing: (ParsedBill & { id: string }) | null
  parseSource: string | null
  hasPdf: boolean
  canConfirm: boolean
  canEditManual: boolean
  billId: string | null
  createdAt: string
}
