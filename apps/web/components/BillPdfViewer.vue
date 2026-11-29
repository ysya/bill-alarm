<script setup lang="ts">
import VuePdfEmbed from 'vue-pdf-embed'
import 'vue-pdf-embed/dist/styles/annotationLayer.css'
import 'vue-pdf-embed/dist/styles/textLayer.css'
import { Loader2, AlertTriangle } from 'lucide-vue-next'

defineProps<{
  source: string
}>()

const loading = ref(true)
const error = ref<string | null>(null)
const pageCount = ref(0)
type PdfPasswordRequest = { callback: (password: string) => void, isWrongPassword: boolean }
const passwordRequest = shallowRef<PdfPasswordRequest | null>(null)
const password = ref('')
function unlock() {
  if (!password.value || !passwordRequest.value) return
  const request = passwordRequest.value
  passwordRequest.value = null
  request.callback(password.value)
  password.value = ''
}

// vue-pdf-embed's `loaded` event emits a pdfjs-dist PDFDocumentProxy; pdfjs-dist
// isn't a direct dependency here, so duck-type just the field we read instead of
// reaching into vue-pdf-embed's transitive dependency for the real type.
function onLoaded(doc: { numPages: number } | null | undefined) {
  loading.value = false
  pageCount.value = doc?.numPages ?? 0
}

function onLoadError(e: unknown) {
  loading.value = false
  error.value = (e as Error)?.message ?? 'PDF 載入失敗'
}
</script>

<template>
  <div class="relative rounded-md border bg-muted overflow-auto max-h-[80vh]">
    <!-- Loading overlay -->
    <div
      v-if="loading && !passwordRequest"
      class="absolute inset-0 flex items-center justify-center text-muted-foreground pointer-events-none"
    >
      <Loader2 class="h-6 w-6 animate-spin" />
    </div>

    <form
      v-if="passwordRequest"
      class="space-y-2 p-4"
      @submit.prevent="unlock"
    >
      <Label for="viewer-pdf-password">輸入密碼以開啟這份 PDF</Label>
      <Input
        id="viewer-pdf-password"
        v-model="password"
        type="password"
        autocomplete="off"
        class="max-w-xs"
        required
      />
      <p
        v-if="passwordRequest.isWrongPassword"
        class="text-sm text-destructive"
        role="alert"
      >
        密碼不正確，請重新輸入。
      </p>
      <Button
        type="submit"
        size="sm"
      >
        開啟 PDF
      </Button>
    </form>
    <!-- Error -->
    <div
      v-else-if="error"
      class="flex flex-col items-center justify-center gap-2 p-6 text-destructive"
    >
      <AlertTriangle class="h-6 w-6" />
      <span class="text-sm">{{ error }}</span>
    </div>

    <!-- All pages, stacked -->
    <VuePdfEmbed
      v-show="!error"
      :source="source"
      class="pdf-canvas"
      @loaded="onLoaded"
      @loading-failed="onLoadError"
      @rendering-failed="onLoadError"
      @password-requested="passwordRequest = $event"
    />
  </div>
</template>

<style scoped>
.pdf-canvas :deep(.vue-pdf-embed__page) {
  margin-bottom: 8px;
}
.pdf-canvas :deep(.vue-pdf-embed__page:last-child) {
  margin-bottom: 0;
}
.pdf-canvas :deep(canvas) {
  width: 100% !important;
  height: auto !important;
  display: block;
}
</style>
