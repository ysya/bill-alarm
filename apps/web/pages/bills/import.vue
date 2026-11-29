<script setup lang="ts">
import { ArrowLeft, Upload } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import type { BillImportDTO } from '@bill-alarm/shared/bill-imports'
import type { BankDTO, ParsedBill } from '@bill-alarm/shared/types'
import { apiErrorMessage, isApiErrorStatus } from '~/lib/utils'

const api = useBillImportApi()
const bankApi = useBankApi()
const items = ref<BillImportDTO[]>([])
const banks = ref<BankDTO[]>([])
const uploadTarget = ref<BillImportDTO>()
const uploadOpen = ref(false)
const busy = ref(false)
const loading = ref(true)
const error = ref('')
const uploadPanel = ref<HTMLElement | null>(null)
let requestId = 0

async function load() {
  const id = ++requestId
  try {
    const [inbox, configured] = await Promise.all([api.list(), bankApi.list()])
    if (id !== requestId) return
    items.value = inbox
    banks.value = configured
    error.value = ''
  }
  catch (e) {
    if (id === requestId) error.value = apiErrorMessage(e)
  }
  finally {
    if (id === requestId) loading.value = false
  }
}

function openUpload(item?: BillImportDTO) {
  uploadTarget.value = item
  uploadOpen.value = true
  nextTick(() => uploadPanel.value?.focus())
}
function closeUpload() {
  uploadOpen.value = false
  uploadTarget.value = undefined
}
function showReview(item: BillImportDTO) {
  // Render the exact preview that came back even if a subsequent list fetch fails.
  requestId++
  items.value = [item, ...items.value.filter(row => row.id !== item.id)]
  nextTick(() => document.getElementById('review-' + item.id)?.focus())
}
async function uploaded(item: BillImportDTO) {
  closeUpload()
  if (item.status === 'confirmed' && item.billId) {
    toast.info('這份帳單已匯入')
    await navigateTo('/bills/' + item.billId)
  }
  else if (item.status === 'pending') showReview(item)
  else await load()
}
async function act(item: BillImportDTO, action: 'confirm' | 'dismiss' | 'preview', fields?: Pick<ParsedBill, 'amount' | 'dueDate' | 'billingPeriod' | 'minimumPayment'>) {
  if (busy.value) return
  busy.value = true
  try {
    if (action === 'preview' && fields) {
      showReview(await api.preview(item, fields))
    }
    else if (action === 'confirm') {
      const { billId } = await api.confirm(item)
      toast.success(item.kind === 'revision' ? '帳單已更新' : '帳單已匯入')
      await navigateTo('/bills/' + billId)
    }
    else if (action === 'dismiss') {
      await api.dismiss(item)
      requestId++
      items.value = items.value.filter(row => row.id !== item.id)
      toast.success('已從待處理清單移除')
    }
  }
  catch (e) {
    toast.error(apiErrorMessage(e))
    if (isApiErrorStatus(e, 409)) await load()
  }
  finally {
    busy.value = false
  }
}

const { onComplete } = useScanEvents()
onComplete.value = load
onMounted(async () => {
  await load()
  if (!items.value.length && !error.value) uploadOpen.value = true
})
useHead({ title: '匯入帳單 - Bill Alarm' })
</script>

<template>
  <div class="mx-auto max-w-3xl space-y-5">
    <NuxtLink
      to="/bills"
      class="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline"
    >
      <ArrowLeft class="size-4" /> 帳單管理
    </NuxtLink>
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-bold tracking-tight">
        匯入帳單
      </h1>
      <Button
        v-if="!uploadOpen && !loading && !error"
        variant="outline"
        :disabled="busy"
        @click="openUpload()"
      >
        <Upload class="mr-2 size-4" />上傳 PDF
      </Button>
    </div>
    <div
      v-if="loading"
      role="status"
      class="text-sm text-muted-foreground"
    >
      載入中…
    </div>
    <div
      v-else-if="error"
      role="alert"
      class="space-y-2 text-sm"
    >
      <p>無法載入待處理帳單。{{ error }}</p>
      <Button
        size="sm"
        variant="outline"
        @click="load"
      >
        重新載入
      </Button>
    </div>
    <template v-else>
      <div
        v-if="uploadOpen"
        ref="uploadPanel"
        tabindex="-1"
      >
        <BillImportUpload
          :key="uploadTarget?.id ?? 'new'"
          :pending="uploadTarget"
          :banks="banks"
          @cancel="closeUpload"
          @uploaded="uploaded"
          @stale="message => { closeUpload(); toast.error(message); load() }"
        />
      </div>
      <section
        class="space-y-3"
        aria-labelledby="pending-imports-heading"
      >
        <h2
          id="pending-imports-heading"
          class="text-lg font-semibold"
        >
          待處理帳單（{{ items.length }}）
        </h2>
        <p
          v-if="!items.length"
          class="text-sm text-muted-foreground"
        >
          目前沒有需要補件或確認的帳單。
        </p>
        <div
          v-for="item in items"
          :id="'review-' + item.id"
          :key="item.id"
          tabindex="-1"
          class="scroll-mt-20 rounded-lg"
        >
          <BillImportCard
            :key="item.version"
            :item="item"
            :busy="busy || uploadOpen"
            @confirm="act(item, 'confirm')"
            @upload="openUpload(item)"
            @dismiss="act(item, 'dismiss')"
            @preview="act(item, 'preview', $event)"
          />
        </div>
      </section>
    </template>
  </div>
</template>
