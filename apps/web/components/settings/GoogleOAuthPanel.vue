<script setup lang="ts">
import { CheckCircle, Copy, ExternalLink, XCircle } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import type { EmailStatus } from '~/types/settings'

const props = defineProps<{ email: EmailStatus }>()
const emit = defineEmits<{ refresh: [] }>()

const settingsApi = useSettingsApi()
const form = ref({ clientId: props.email.google.clientId ?? '', clientSecret: '' })
const busy = ref(false)
const showClientForm = ref(!props.email.google.linked)

const active = computed(() => props.email.provider === 'gmail-oauth')
// A stored own client can be reused for re-linking without retyping the secret.
const canLinkWithoutForm = computed(() => props.email.google.ownClient || props.email.oauth.defaultClient)

async function copyRedirectUri() {
  await navigator.clipboard.writeText(props.email.oauth.redirectUri)
  toast.success('已複製重新導向 URI')
}

async function link() {
  const clientId = form.value.clientId.trim()
  const clientSecret = form.value.clientSecret.trim()
  if ((clientId && !clientSecret) || (!clientId && clientSecret)) {
    toast.error('Client ID 與 Client Secret 需要一起填寫')
    return
  }
  if (!clientId && !canLinkWithoutForm.value) {
    toast.error('請填入 Client ID 與 Client Secret')
    return
  }
  busy.value = true
  try {
    const { authUrl } = await settingsApi.startGoogleOAuth(clientId ? { clientId, clientSecret } : undefined)
    window.location.href = authUrl
  }
  catch (e) {
    toast.error('無法開始 Google 授權', { description: String(e) })
    busy.value = false
  }
}

async function useThis() {
  busy.value = true
  try {
    await settingsApi.switchMailboxProvider('gmail-oauth')
    toast.success('已改用 Google 授權掃描信箱')
    emit('refresh')
  }
  catch (e) {
    toast.error('切換失敗', { description: String(e) })
  }
  finally {
    busy.value = false
  }
}

async function disconnect() {
  busy.value = true
  try {
    await settingsApi.disconnectGoogle()
    toast.success('已中斷 Google 授權')
    emit('refresh')
  }
  catch (e) {
    toast.error('中斷失敗', { description: String(e) })
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="space-y-3">
    <p class="text-xs text-muted-foreground">
      透過 Google 官方授權，只取得「讀取 Gmail」權限（gmail.readonly），不用 App Password，也不會存你的 Google 密碼。可隨時在這裡或 Google 帳戶中撤銷。
    </p>

    <!-- Linked -->
    <template v-if="email.google.linked">
      <Alert
        v-if="active && email.connected === false"
        variant="destructive"
      >
        <XCircle class="h-4 w-4" />
        <AlertTitle>Google 授權無法使用</AlertTitle>
        <AlertDescription>{{ email.message }}</AlertDescription>
      </Alert>
      <div
        v-else
        class="flex items-center gap-2 text-sm"
      >
        <CheckCircle class="h-4 w-4 text-green-500" />
        <span>已連結 {{ email.google.email }}</span>
        <span
          v-if="!active"
          class="text-xs text-muted-foreground"
        >（目前未使用）</span>
      </div>
      <div class="flex flex-wrap justify-end gap-2">
        <Button
          v-if="!active"
          size="sm"
          :disabled="busy"
          @click="useThis"
        >
          改用 Google 授權
        </Button>
        <Button
          size="sm"
          variant="ghost"
          :disabled="busy"
          @click="showClientForm = !showClientForm"
        >
          重新連結
        </Button>
        <Button
          size="sm"
          variant="ghost"
          class="text-destructive"
          :disabled="busy"
          @click="disconnect"
        >
          中斷連結
        </Button>
      </div>
    </template>

    <!-- Link / re-link -->
    <form
      v-if="showClientForm"
      class="space-y-3 rounded-lg border border-border p-3"
      @submit.prevent="link"
    >
      <details
        class="text-xs text-muted-foreground"
        :open="!email.google.linked && !email.oauth.defaultClient"
      >
        <summary class="cursor-pointer font-medium text-foreground">
          第一次設定：建立你自己的 OAuth client（約 5 分鐘）
        </summary>
        <ol class="mt-2 list-decimal space-y-2 pl-5">
          <li>
            用要掃描的那個 Google 帳號登入
            <a
              href="https://console.cloud.google.com/"
              target="_blank"
              class="inline-flex items-center gap-0.5 underline"
            >Google Cloud Console<ExternalLink class="h-3 w-3" /></a>，在 Google Auth Platform 選擇
            <a
              href="https://support.google.com/cloud/answer/15544987"
              target="_blank"
              class="inline-flex items-center gap-0.5 underline"
            >Personal mode<ExternalLink class="h-3 w-3" /></a>
            （自用免審核，授權也不會 7 天就過期）。
          </li>
          <li>
            應用程式類型選「網頁應用程式」，「已授權的重新導向 URI」填入：
            <div class="mt-1 flex items-center gap-1">
              <code class="break-all rounded bg-muted px-1.5 py-0.5 text-foreground">{{ email.oauth.redirectUri }}</code>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                class="h-6 px-1.5"
                @click="copyRedirectUri"
              >
                <Copy class="h-3.5 w-3.5" />
              </Button>
            </div>
            <p class="mt-1">
              網址不對的話，請管理員把 <code class="rounded bg-muted px-1">APP_BASE_URL</code> 設成你實際開啟 Bill Alarm 的網址。
            </p>
          </li>
          <li>到「API 和服務 → 程式庫」啟用 <span class="font-medium text-foreground">Gmail API</span>。</li>
          <li>把 Client ID 與 Client Secret 貼到下方，按「連結 Google 帳號」。</li>
        </ol>
        <p class="mt-2">
          Personal mode 的 client 只有建立它的帳號能授權，家人需要各自建立一個；或由管理員設定共用的 <code class="rounded bg-muted px-1">GOOGLE_OAUTH_CLIENT_ID</code>。
        </p>
      </details>

      <p
        v-if="canLinkWithoutForm"
        class="text-xs text-muted-foreground"
      >
        {{ email.google.ownClient ? '留空會沿用你上次的 OAuth client。' : '留空會使用伺服器預設的 OAuth client。' }}
      </p>
      <div class="space-y-2">
        <Label for="gClientId">Client ID</Label>
        <Input
          id="gClientId"
          v-model="form.clientId"
          placeholder="xxxxxxxx.apps.googleusercontent.com"
          autocomplete="off"
        />
      </div>
      <div class="space-y-2">
        <Label for="gClientSecret">Client Secret</Label>
        <Input
          id="gClientSecret"
          v-model="form.clientSecret"
          type="password"
          placeholder="GOCSPX-..."
          autocomplete="off"
        />
      </div>
      <div class="flex justify-end">
        <Button
          type="submit"
          size="sm"
          :disabled="busy"
        >
          {{ busy ? '前往 Google...' : '連結 Google 帳號' }}
        </Button>
      </div>
    </form>
  </div>
</template>
