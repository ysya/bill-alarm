<script setup lang="ts">
import { AlertTriangle } from 'lucide-vue-next'
import type { MailboxHealthDTO } from '@bill-alarm/shared/types'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'

const props = defineProps<{ health: MailboxHealthDTO }>()

const since = computed(() => props.health.failingSince
  ? new Date(props.health.failingSince).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '')
</script>

<template>
  <Alert
    v-if="health.failingSince"
    variant="destructive"
  >
    <AlertTriangle class="h-4 w-4" />
    <AlertTitle>
      {{ health.authFailed ? '信箱拒絕登入，帳單掃描已暫停' : '信箱連線失敗，新帳單可能沒有被收進來' }}
    </AlertTitle>
    <AlertDescription class="space-y-1">
      <p
        v-if="health.lastError"
        class="break-words"
      >
        {{ health.lastError }}
      </p>
      <p class="text-xs">
        自 {{ since }} 起失敗。<NuxtLink
          to="/settings#data-source"
          class="underline underline-offset-4"
        >前往信箱設定</NuxtLink>
      </p>
    </AlertDescription>
  </Alert>
</template>
