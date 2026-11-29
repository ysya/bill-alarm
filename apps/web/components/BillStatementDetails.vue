<template>
  <Card v-if="hasDetails || bill.canReadStatementDetails">
    <CardHeader>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <CardTitle class="text-base">
          帳單金額明細
        </CardTitle>
        <Button
          v-if="bill.canReadStatementDetails"
          variant="outline"
          size="sm"
          :disabled="busy || disabled"
          @click="$emit('read')"
        >
          <Loader2
            v-if="busy"
            class="h-4 w-4 animate-spin"
          />
          <FileText
            v-else
            class="h-4 w-4"
          />
          {{ busy ? '讀取中…' : '從原始 PDF 補讀' }}
        </Button>
      </div>
      <CardDescription v-if="!hasDetails">
        可用此銀行的帳單規則讀取金額明細。
      </CardDescription>
    </CardHeader>
    <CardContent
      v-if="hasDetails"
      class="space-y-4"
    >
      <dl class="space-y-2 text-sm">
        <div
          v-for="key in visibleKeys"
          :key="key"
          class="flex items-baseline justify-between gap-3"
        >
          <dt class="text-muted-foreground">
            {{ STATEMENT_DETAIL_LABELS[key] }}
          </dt>
          <dd :class="bill[key] == null ? 'text-muted-foreground' : 'tabular-nums'">
            {{ bill[key] == null ? '未取得' : formatAmount(bill[key]) }}
          </dd>
        </div>
        <div class="flex justify-between gap-3 border-t pt-3 font-medium">
          <dt>本期應繳金額</dt>
          <dd class="tabular-nums">
            {{ formatAmount(bill.amount) }}
          </dd>
        </div>
      </dl>
      <p
        v-if="bill.paymentsReceived != null || bill.paymentsAndAdjustments != null"
        class="text-sm text-muted-foreground"
      >
        {{ bill.paymentsReceived != null ? '可用已繳款金額核對上期繳費紀錄。' : '此金額含回饋與調整，核對上期實付金額時請參照原始帳單。' }}
      </p>
    </CardContent>
  </Card>
</template>

<script setup lang="ts">
import { FileText, Loader2 } from 'lucide-vue-next'
import { formatAmount } from '@bill-alarm/shared/format'
import { STATEMENT_DETAIL_LABELS, statementDetailKeys, type BillDetailDTO } from '@bill-alarm/shared/types'

const props = defineProps<{ bill: BillDetailDTO, busy: boolean, disabled: boolean }>()
defineEmits<{ read: [] }>()

const hasDetails = computed(() => statementDetailKeys.some(key => props.bill[key] != null))
const visibleKeys = computed(() => statementDetailKeys.filter((key) => {
  if (key === 'paymentsAndAdjustments') return props.bill.paymentsAndAdjustments != null
  if (key === 'paymentsReceived') return props.bill.paymentsReceived != null || props.bill.paymentsAndAdjustments == null
  return true
}))
</script>
