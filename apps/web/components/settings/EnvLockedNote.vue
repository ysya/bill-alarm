<script setup lang="ts">
import { Lock } from 'lucide-vue-next'

defineProps<{ names: string[] }>()
</script>

<template>
  <div
    v-if="names.length"
    class="flex items-start gap-2 rounded-lg border border-border bg-muted/30 p-2.5 text-xs text-muted-foreground"
  >
    <Lock class="mt-0.5 h-3.5 w-3.5 shrink-0" />
    <p>
      以下設定由環境變數控制，這裡無法修改：<template
        v-for="(name, i) in names"
        :key="name"
      >
        <code class="rounded bg-muted px-1">{{ name }}</code><span v-if="i < names.length - 1">、</span>
      </template>。要變更請修改 <code class="rounded bg-muted px-1">.env</code> 後重新啟動容器。
    </p>
  </div>
</template>
