import type { BillImportDTO } from '@bill-alarm/shared/bill-imports'
import type { ParsedBill } from '@bill-alarm/shared/types'

export function useBillImportApi() {
  const { get, post } = useApi()
  return {
    list: () => get<BillImportDTO[]>('/bill-imports'),
    upload: (data: FormData) => post<BillImportDTO>('/bill-imports/upload', data),
    preview: (item: BillImportDTO, fields: Pick<ParsedBill, 'billingPeriod' | 'amount' | 'dueDate' | 'minimumPayment'>) =>
      post<BillImportDTO>(`/bill-imports/${item.id}/preview`, { ...fields, version: item.version }),
    confirm: (item: BillImportDTO) =>
      post<{ billId: string }>(`/bill-imports/${item.id}/confirm`, { version: item.version }),
    dismiss: (item: BillImportDTO) =>
      post<{ success: boolean }>(`/bill-imports/${item.id}/dismiss`, { version: item.version }),
  }
}
