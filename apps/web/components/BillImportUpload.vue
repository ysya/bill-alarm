<script setup lang="ts">
import { FileText, Loader2, Upload, X } from 'lucide-vue-next'
import type { BillImportDTO } from '@bill-alarm/shared/bill-imports'
import type { BankDTO } from '@bill-alarm/shared/types'
import { apiErrorMessage, isApiErrorStatus } from '~/lib/utils'

const props = defineProps<{ banks: BankDTO[], pending?: BillImportDTO }>()
const emit = defineEmits<{ uploaded: [BillImportDTO], cancel: [], stale: [string] }>()
const api = useBillImportApi()
const bankId = ref(props.pending?.bankId ?? (props.banks.length === 1 ? props.banks[0]!.id : ''))
const password = ref('')
const file = shallowRef<File | null>(null)
const dragging = ref(false)
const busy = ref(false)
const error = ref('')

function selectFile(files: FileList | null) {
  if (busy.value || !files?.length) return
  const next = files[0]!
  error.value = ''
  if (files.length !== 1 || (!/\.pdf$/i.test(next.name) && next.type !== 'application/pdf')) {
    error.value = '請選擇一份 PDF 帳單。'
  }
  else if (next.size === 0 || next.size > 10 * 1024 * 1024) {
    error.value = 'PDF 必須有內容，且不可超過 10 MB。'
  }
  file.value = error.value ? null : next
}

async function upload() {
  if (!file.value || !bankId.value || busy.value) return
  const data = new FormData()
  data.set('bankId', bankId.value)
  data.set('file', file.value)
  if (password.value) data.set('password', password.value)
  if (props.pending) {
    data.set('pendingId', props.pending.id)
    data.set('version', String(props.pending.version))
  }
  busy.value = true
  error.value = ''
  try {
    const result = await api.upload(data)
    password.value = ''
    emit('uploaded', result)
  }
  catch (e) {
    error.value = apiErrorMessage(e)
    if (props.pending && isApiErrorStatus(e, 409)) emit('stale', error.value)
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <Card class="p-4 sm:p-5">
    <form
      class="space-y-4"
      @submit.prevent="upload"
    >
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-lg font-semibold">
          {{ pending ? '補上 ' + pending.bankName + ' 的 PDF' : '匯入 PDF 帳單' }}
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="關閉上傳"
          :disabled="busy"
          @click="emit('cancel')"
        >
          <X class="size-4" />
        </Button>
      </div>
      <div
        v-if="banks.length || pending"
        class="space-y-4"
      >
        <div
          v-if="!pending"
          class="space-y-1.5"
        >
          <Label for="import-bank">發卡銀行</Label>
          <Select
            v-model="bankId"
            :disabled="busy"
          >
            <SelectTrigger
              id="import-bank"
              class="w-full sm:max-w-xs"
            >
              <SelectValue placeholder="選擇銀行" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="bank in banks"
                :key="bank.id"
                :value="bank.id"
              >
                {{ bank.name }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
        <label
          class="relative flex cursor-pointer flex-col items-center gap-2 rounded-md border border-dashed px-3 py-5 text-center focus-within:ring-2 focus-within:ring-ring"
          :class="dragging ? 'border-primary bg-muted' : 'border-input hover:bg-muted/50'"
          @dragover.prevent="dragging = true"
          @dragleave.prevent="dragging = false"
          @drop.prevent="dragging = false; selectFile($event.dataTransfer?.files ?? null)"
        >
          <component
            :is="file ? FileText : Upload"
            class="size-5 text-muted-foreground"
          />
          <span class="max-w-full break-all text-sm font-medium">{{ file?.name || '選擇或拖入 PDF' }}</span>
          <span class="text-xs text-muted-foreground">單一檔案，上限 10 MB</span>
          <input
            type="file"
            accept=".pdf,application/pdf"
            class="sr-only"
            aria-label="選擇帳單 PDF"
            :disabled="busy"
            @change="selectFile(($event.target as HTMLInputElement).files)"
          >
        </label>
        <details class="text-sm">
          <summary class="w-fit cursor-pointer text-muted-foreground">
            使用這份 PDF 的專用密碼
          </summary>
          <div class="mt-2 max-w-xs space-y-1.5">
            <Label for="import-password">本次開檔密碼</Label>
            <Input
              id="import-password"
              v-model="password"
              type="password"
              autocomplete="off"
              :disabled="busy"
            />
            <p class="text-xs text-muted-foreground">
              留空會使用銀行設定的密碼。
            </p>
          </div>
        </details>
        <p
          v-if="error"
          role="alert"
          class="text-sm text-destructive"
        >
          {{ error }}
        </p>
        <Button
          type="submit"
          :disabled="busy || !file || !bankId"
        >
          <Loader2
            v-if="busy"
            class="mr-2 size-4 animate-spin"
          />
          {{ busy ? '正在讀取帳單' : '預覽帳單' }}
        </Button>
      </div>
      <div
        v-else
        class="text-sm"
      >
        請先到<NuxtLink
          to="/banks"
          class="underline underline-offset-4"
        >銀行管理</NuxtLink>新增或啟用發卡銀行。
      </div>
    </form>
  </Card>
</template>
