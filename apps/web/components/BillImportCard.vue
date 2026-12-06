<script setup lang="ts">
import type { BillImportDTO } from '@bill-alarm/shared/bill-imports'
import { formatAmount } from '@bill-alarm/shared/format'
import { STATEMENT_DETAIL_LABELS, statementDetailKeys, type ParsedBill } from '@bill-alarm/shared/types'

const props = defineProps<{ item: BillImportDTO, busy: boolean }>()
const emit = defineEmits<{
  confirm: []
  upload: []
  dismiss: []
  preview: [Pick<ParsedBill, 'amount' | 'dueDate' | 'billingPeriod' | 'minimumPayment'>]
}>()
const editing = ref(false)
const dismissing = ref(false)
const form = reactive({
  period: props.item.parsed?.billingPeriod ?? '',
  due: props.item.parsed?.dueDate ?? '',
  amount: String(props.item.parsed?.amount ?? ''),
  minimum: String(props.item.parsed?.minimumPayment ?? ''),
})
const title = computed(() => {
  if (props.item.kind === 'revision') return '帳單更正'
  if (!props.item.canConfirm) return props.item.hasPdf ? '待核對 PDF' : '待補帳單'
  return '待確認'
})
const sourceDate = computed(() => new Date(props.item.receivedAt || props.item.createdAt).toLocaleDateString('zh-TW'))
const sourceLabel = computed(() => {
  if (props.item.parseSource === 'manual') return '手動填寫'
  if (props.item.parseSource === 'body') return '信件內文'
  if (props.item.hasPdf) return 'PDF 文件'
  if (props.item.kind === 'link') return '帳單連結通知'
  return '帳單通知'
})
const fields: { key: keyof ParsedBill, label: string }[] = [
  { key: 'billingPeriod', label: '帳期' }, { key: 'dueDate', label: '繳款截止日' },
  { key: 'amount', label: '本期應繳' }, { key: 'minimumPayment', label: '最低應繳' },
  ...statementDetailKeys.map(key => ({ key, label: STATEMENT_DETAIL_LABELS[key] })),
]
const visibleFields = computed(() => fields.filter(({ key }) => props.item.parsed?.[key] != null))
function display(value: string | number | null | undefined) {
  return typeof value === 'number' ? formatAmount(value) : value ?? '未記錄'
}
function preview() {
  if (!String(form.amount).trim() || !form.due || !form.period) return
  emit('preview', {
    amount: Number(form.amount), dueDate: form.due, billingPeriod: form.period,
    ...(form.minimum !== '' ? { minimumPayment: Number(form.minimum) } : {}),
  })
}
</script>

<template>
  <Card class="min-w-0 space-y-3 p-4 sm:p-5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="font-semibold">
        {{ item.bankName }}
      </h3>
      <Badge variant="outline">
        {{ title }}
      </Badge>
    </div>
    <p class="break-words text-sm text-muted-foreground">
      {{ sourceLabel }} · {{ sourceDate }}<span v-if="item.subject"> · {{ item.subject }}</span>
    </p>
    <p
      v-if="item.warning"
      class="rounded-md border p-2 text-sm"
    >
      {{ item.warning }}
    </p>
    <p
      v-if="!item.canConfirm && !item.warning && !editing"
      class="text-sm"
    >
      {{ item.hasPdf ? '請核對 PDF 上的帳期、應繳金額與截止日，再填寫資料。' : '請從銀行原信或網銀核對這期帳單，再補上 PDF 或填寫資料。' }}
    </p>
    <div
      v-if="visibleFields.length && !editing"
      class="overflow-x-auto"
    >
      <table class="w-full text-left text-sm tabular-nums">
        <caption class="sr-only">
          {{ item.bankName }}帳單預覽
        </caption>
        <thead
          v-if="item.existing"
          class="text-xs text-muted-foreground"
        >
          <tr>
            <th scope="col">
              欄位
            </th>
            <th scope="col">
              原帳單
            </th>
            <th scope="col">
              這次匯入
            </th>
          </tr>
        </thead>
        <tbody class="divide-y">
          <tr
            v-for="field in visibleFields"
            :key="field.key"
          >
            <th
              scope="row"
              class="py-1.5 pr-2 font-normal text-muted-foreground"
            >
              {{ field.label }}
            </th>
            <td
              v-if="item.existing"
              class="pr-2 text-muted-foreground"
            >
              {{ display(item.existing[field.key]) }}
            </td>
            <td :class="{ 'font-semibold': field.key === 'amount' || (item.existing && item.existing[field.key] !== item.parsed?.[field.key]) }">
              {{ display(item.parsed?.[field.key]) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div
      v-if="item.hasPdf || item.existing"
      class="flex flex-wrap gap-4 text-sm"
    >
      <a
        v-if="item.hasPdf"
        :href="`/api/bill-imports/${item.id}/pdf`"
        target="_blank"
        rel="noopener"
        class="underline underline-offset-4"
      >開啟這份 PDF</a>
      <NuxtLink
        v-if="item.existing"
        :to="`/bills/${item.existing.id}`"
        class="underline underline-offset-4"
      >
        查看原帳單
      </NuxtLink>
    </div>
    <form
      v-if="editing"
      class="space-y-3"
      @submit.prevent="preview"
    >
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="space-y-1 text-sm">帳期
          <Input
            v-model="form.period"
            required
            type="month"
          />
        </label>
        <label class="space-y-1 text-sm">繳款截止日
          <Input
            v-model="form.due"
            required
            type="date"
          />
        </label>
        <label class="space-y-1 text-sm">本期應繳（元）
          <Input
            v-model="form.amount"
            required
            type="number"
            step="1"
          />
        </label>
        <label class="space-y-1 text-sm">最低應繳（選填）
          <Input
            v-model="form.minimum"
            type="number"
            min="0"
            step="1"
          />
        </label>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button
          size="sm"
          type="submit"
          :disabled="busy"
        >
          預覽填寫資料
        </Button>
        <Button
          size="sm"
          variant="ghost"
          type="button"
          :disabled="busy"
          @click="editing = false"
        >
          取消
        </Button>
      </div>
    </form>
    <div
      v-else-if="dismissing"
      class="flex flex-wrap items-center gap-2"
    >
      <span class="text-sm">從待處理清單移除這筆？</span>
      <Button
        size="sm"
        variant="outline"
        :disabled="busy"
        @click="emit('dismiss')"
      >
        確認忽略
      </Button>
      <Button
        size="sm"
        variant="ghost"
        :disabled="busy"
        @click="dismissing = false"
      >
        取消
      </Button>
    </div>
    <div
      v-else
      class="flex flex-wrap gap-2"
    >
      <Button
        v-if="item.canConfirm"
        size="sm"
        :disabled="busy"
        @click="emit('confirm')"
      >
        {{ item.kind === 'revision' ? '確認套用更正' : '確認匯入' }}
      </Button>
      <Button
        v-if="!item.canConfirm && !item.hasPdf"
        size="sm"
        :disabled="busy"
        @click="emit('upload')"
      >
        補上 PDF
      </Button>
      <Button
        v-if="item.canEditManual"
        size="sm"
        variant="outline"
        :disabled="busy"
        @click="editing = true"
      >
        {{ item.canConfirm ? '修改帳單資料' : '填寫帳單資料' }}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        :disabled="busy"
        @click="dismissing = true"
      >
        忽略
      </Button>
    </div>
  </Card>
</template>
