import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import prisma from '@/prisma.js'
import { GmailImapProvider } from '@/services/email/providers/gmail-imap.js'
import { activeMailboxProvider, mailboxConfigured, verifyConnectionFor, type MailboxOwner } from '@/services/email/index.js'
import {
  beginAuthorization, defaultOAuthClient, exchangeCode, fetchGmailAddress, redirectUriFor, revokeToken,
  takePendingAuthorization, type OAuthClient,
} from '@/services/email/google-oauth.js'
import { decryptSecret, encryptSecret } from '@/services/secrets.js'
import { checkImapTarget } from '@/services/email/host-guard.js'
import { RESET_MAILBOX_HEALTH, mailboxHealthOf } from '@/services/mailbox-health.js'
import { getSetting, KEYS } from '@/services/settings.js'
import { logger } from '@/index.js'
import { getAuthUser } from './auth.js'

const app = new Hono()

const imapConfigSchema = z.object({
  host: z.string().min(1).default('imap.gmail.com'),
  port: z.number().int().min(1).max(65535).default(993),
  user: z.string().min(1),
  password: z.string().min(1),
})

// Test connection with provided IMAP credentials (does not save)
app.post('/test', zValidator('json', imapConfigSchema), async (c) => {
  const cfg = c.req.valid('json')
  const blocked = await checkImapTarget(cfg.host, cfg.port)
  if (blocked) return c.json({ ok: false, error: blocked })
  const provider = new GmailImapProvider(cfg)
  const result = await provider.verify()
  return c.json(result)
})

// Save the CURRENT user's IMAP config and make IMAP the active mailbox.
// A stored Google grant is kept, so the user can switch back without re-linking.
app.post('/save', zValidator('json', imapConfigSchema.extend({
  provider: z.literal('gmail-imap').default('gmail-imap'),
})), async (c) => {
  const { host, port, user, password } = c.req.valid('json')
  const blocked = await checkImapTarget(host, port)
  if (blocked) return c.json({ error: blocked }, 400)
  await prisma.user.update({
    where: { id: getAuthUser(c).id },
    // New credentials start a fresh health episode: the old failure no longer applies.
    data: {
      mailboxProvider: 'imap',
      imapHost: host, imapPort: port, imapUser: user, imapPassword: encryptSecret(password),
      ...RESET_MAILBOX_HEALTH,
    },
  })
  return c.json({ success: true })
})

// Switch between stored connections without re-entering anything.
app.post('/provider', zValidator('json', z.object({ provider: z.enum(['imap', 'gmail-oauth']) })), async (c) => {
  const { provider } = c.req.valid('json')
  const me = await prisma.user.findUnique({ where: { id: getAuthUser(c).id } })
  if (!me) return c.json({ error: 'unauthorized' }, 401)
  if (!mailboxConfigured({ ...me, mailboxProvider: provider })) {
    return c.json({ error: provider === 'imap' ? '尚未設定 IMAP 帳密' : '尚未連結 Google 帳號' }, 400)
  }
  await prisma.user.update({ where: { id: me.id }, data: { mailboxProvider: provider, ...RESET_MAILBOX_HEALTH } })
  return c.json({ success: true })
})

function redirectUri(c: Parameters<typeof getAuthUser>[0], appBaseUrl: string | null): string {
  return redirectUriFor(appBaseUrl, c.req.url, c.req.header('x-forwarded-proto'))
}

// Start linking a Google account (read-only Gmail). Returns Google's consent URL.
app.post('/oauth/start', zValidator('json', z.object({
  clientId: z.string().trim().max(300).optional(),
  clientSecret: z.string().trim().max(300).optional(),
})), async (c) => {
  const me = await prisma.user.findUnique({ where: { id: getAuthUser(c).id } })
  if (!me) return c.json({ error: 'unauthorized' }, 401)
  const { clientId, clientSecret } = c.req.valid('json')

  let client: OAuthClient | null = null
  let ownClient = false
  if (clientId && clientSecret) {
    client = { clientId, clientSecret }
    ownClient = true
  } else if (clientId || clientSecret) {
    return c.json({ error: 'Client ID 與 Client Secret 需要一起填寫' }, 400)
  } else if (me.googleClientId && me.googleClientSecret) {
    client = { clientId: me.googleClientId, clientSecret: decryptSecret(me.googleClientSecret) }
    ownClient = true
  } else {
    client = defaultOAuthClient()
  }
  if (!client) return c.json({ error: '請填入你自己的 Google OAuth Client ID 與 Client Secret' }, 400)

  const authUrl = beginAuthorization({
    userId: me.id,
    client,
    ownClient,
    redirectUri: redirectUri(c, await getSetting(KEYS.APP_BASE_URL)),
    loginHint: me.googleEmail ?? (me.imapUser?.includes('@') ? me.imapUser : undefined),
  })
  return c.json({ authUrl })
})

// Google redirects the browser here. The session cookie (SameSite=Lax) comes
// along on this top-level navigation, so authGuard has already identified the user.
app.get('/oauth/callback', async (c) => {
  const done = (params: Record<string, string>) =>
    c.redirect(`/settings?${new URLSearchParams(params)}#data-source`, 302)
  const userId = getAuthUser(c).id
  const state = c.req.query('state') ?? ''
  const pendingAuth = takePendingAuthorization(state, userId)
  if (!pendingAuth) return done({ mailbox_error: '授權連結已過期或無效，請重新連結' })

  const denied = c.req.query('error')
  if (denied) return done({ mailbox_error: denied === 'access_denied' ? '已取消 Google 授權' : `Google 授權失敗：${denied}` })
  const code = c.req.query('code')
  if (!code) return done({ mailbox_error: 'Google 沒有回傳授權碼' })

  try {
    const tokens = await exchangeCode(pendingAuth, code)
    const email = await fetchGmailAddress(tokens.accessToken)
    const me = await prisma.user.findUnique({ where: { id: userId }, select: { googleRefreshToken: true } })
    await prisma.user.update({
      where: { id: userId },
      data: {
        mailboxProvider: 'gmail-oauth',
        googleEmail: email,
        googleClientId: pendingAuth.ownClient ? pendingAuth.client.clientId : null,
        googleClientSecret: pendingAuth.ownClient ? encryptSecret(pendingAuth.client.clientSecret) : null,
        googleRefreshToken: encryptSecret(tokens.refreshToken),
        ...RESET_MAILBOX_HEALTH,
      },
    })
    // Re-linking leaves the old grant valid at Google; drop it.
    const previous = me?.googleRefreshToken ? decryptSecret(me.googleRefreshToken) : null
    if (previous && previous !== tokens.refreshToken) await revokeToken(previous)
    return done({ mailbox: 'google-connected' })
  } catch (e) {
    logger.warn({ error: (e as Error).message }, 'Google OAuth callback failed')
    return done({ mailbox_error: (e as Error).message })
  }
})

// Unlink Google: revoke at Google (best-effort) and forget the grant.
app.delete('/oauth', async (c) => {
  const me = await prisma.user.findUnique({ where: { id: getAuthUser(c).id } })
  if (!me) return c.json({ error: 'unauthorized' }, 401)
  if (me.googleRefreshToken) await revokeToken(decryptSecret(me.googleRefreshToken))
  await prisma.user.update({
    where: { id: me.id },
    data: {
      googleEmail: null, googleRefreshToken: null, googleClientId: null, googleClientSecret: null,
      ...(activeMailboxProvider(me) === 'gmail-oauth' ? { mailboxProvider: 'imap', ...RESET_MAILBOX_HEALTH } : {}),
    },
  })
  return c.json({ success: true })
})

function statusOf(me: MailboxOwner & Parameters<typeof mailboxHealthOf>[0], redirect: string) {
  return {
    provider: activeMailboxProvider(me),
    /** The ACTIVE connection is usable (kept for older clients). */
    hasCredentials: mailboxConfigured(me),
    imapConfigured: !!(me.imapUser && me.imapPassword),
    host: me.imapHost || 'imap.gmail.com',
    port: me.imapPort || 993,
    user: me.imapUser,
    google: {
      email: me.googleEmail ?? null,
      linked: !!me.googleRefreshToken,
      ownClient: !!me.googleClientId,
      clientId: me.googleClientId ?? null,
    },
    oauth: { redirectUri: redirect, defaultClient: !!defaultOAuthClient() },
    health: mailboxHealthOf(me),
  }
}

// Current user's mailbox config. By default this is a cheap DB-only read; pass
// ?verify=1 to additionally probe the active connection (adds connected/message/email).
app.get('/status', async (c) => {
  const me = await prisma.user.findUnique({ where: { id: getAuthUser(c).id } })
  if (!me) return c.json({ error: 'unauthorized' }, 401)
  const base = statusOf(me, redirectUri(c, await getSetting(KEYS.APP_BASE_URL)))
  if (c.req.query('verify') !== '1') return c.json(base)

  const conn = base.hasCredentials
    ? await verifyConnectionFor(me)
    : { connected: false, message: '信箱尚未設定' }
  return c.json({
    ...base,
    connected: conn.connected,
    message: conn.message,
    email: conn.email,
  })
})

export default app
