import { GmailImapProvider } from './providers/gmail-imap.js'
import { GmailApiProvider } from './providers/gmail-api.js'
import { defaultOAuthClient, type OAuthClient } from './google-oauth.js'
import { decryptSecret } from '@/services/secrets.js'
import type { EmailProvider } from './types.js'

export type { EmailProvider, EmailMessage, Attachment, MessageRef, SearchCriteria, VerifyResult } from './types.js'

export const MAILBOX_PROVIDERS = ['imap', 'gmail-oauth'] as const
export type MailboxProviderKind = typeof MAILBOX_PROVIDERS[number]

export interface MailboxOwner {
  imapHost: string | null
  imapPort: number | null
  imapUser: string | null
  imapPassword: string | null
  /** Absent on legacy call sites/tests ⇒ 'imap'. */
  mailboxProvider?: string | null
  googleEmail?: string | null
  googleClientId?: string | null
  googleClientSecret?: string | null
  googleRefreshToken?: string | null
}

export function activeMailboxProvider(owner: MailboxOwner): MailboxProviderKind {
  return owner.mailboxProvider === 'gmail-oauth' ? 'gmail-oauth' : 'imap'
}

/** The OAuth client for this user's grant: their own, else the server default. */
export function oauthClientFor(owner: MailboxOwner): OAuthClient | null {
  if (owner.googleClientId && owner.googleClientSecret) {
    return { clientId: owner.googleClientId, clientSecret: decryptSecret(owner.googleClientSecret) }
  }
  return defaultOAuthClient()
}

/** Whether the ACTIVE provider has what it needs (cheap; no network). */
export function mailboxConfigured(owner: MailboxOwner): boolean {
  if (activeMailboxProvider(owner) === 'gmail-oauth') {
    return !!(owner.googleRefreshToken && owner.googleEmail && (owner.googleClientId || defaultOAuthClient()))
  }
  return !!(owner.imapUser && owner.imapPassword)
}

/**
 * Build the user's active mailbox provider, or null when it isn't set up. The
 * single choke point for all mailbox use (routes/email.ts, routes/parser-lab.ts,
 * services/email-parser.ts) — decrypting here means none of those call sites
 * need to know which secrets are encrypted at rest. Throws if a secret is
 * `enc:v1:`-encrypted but ENCRYPTION_KEY is no longer configured.
 */
export function getEmailProviderFor(owner: MailboxOwner): EmailProvider | null {
  if (!mailboxConfigured(owner)) return null
  if (activeMailboxProvider(owner) === 'gmail-oauth') {
    const client = oauthClientFor(owner)
    if (!client) return null
    return new GmailApiProvider({
      client,
      refreshToken: decryptSecret(owner.googleRefreshToken!),
      email: owner.googleEmail!,
    })
  }
  return new GmailImapProvider({
    host: owner.imapHost || 'imap.gmail.com',
    port: owner.imapPort || 993,
    user: owner.imapUser!,
    password: decryptSecret(owner.imapPassword!),
  })
}

export async function verifyConnectionFor(owner: MailboxOwner): Promise<{ connected: boolean; message: string; email?: string }> {
  const provider = getEmailProviderFor(owner)
  if (!provider) return { connected: false, message: '信箱尚未設定' }
  const result = await provider.verify()
  if (!result.ok) return { connected: false, message: `連線失敗：${result.error}` }
  return { connected: true, message: `已連線：${result.email}`, email: result.email }
}
