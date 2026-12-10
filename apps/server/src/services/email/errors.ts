/**
 * Mailbox-level failures (cannot log in / cannot reach the server), as opposed
 * to per-message problems. Providers throw errors carrying
 * `authenticationFailed: true` when the server rejected the credentials —
 * imapflow does this for IMAP LOGIN/AUTHENTICATE, and our own providers set it
 * for revoked OAuth grants.
 */
export interface MailboxFailure {
  /** The server rejected the credentials: retrying will not help. */
  auth: boolean
  /** User-facing explanation (zh-TW), including the server's own wording. */
  reason: string
}

export class MailboxAuthError extends Error {
  readonly authenticationFailed = true
  constructor(message: string) {
    super(message)
    this.name = 'MailboxAuthError'
  }
}

export function isMailboxAuthError(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { authenticationFailed?: unknown }).authenticationFailed === true
}

/** imapflow puts the server's text in `response` and leaves a generic
 *  "Command failed" in `message`; prefer whichever says more. */
function serverText(e: unknown): string {
  if (!e || typeof e !== 'object') return String(e)
  const { message, response } = e as { message?: unknown; response?: unknown }
  if (typeof response === 'string' && response.trim()) return response.trim()
  return typeof message === 'string' && message ? message : String(e)
}

export function describeMailboxError(e: unknown): MailboxFailure {
  const text = serverText(e)
  if (isMailboxAuthError(e)) {
    return {
      auth: true,
      reason: `信箱拒絕登入（${text}）。若使用 Gmail App Password：修改 Google 密碼後所有 App Password 都會失效，請重新產生後到設定頁更新；若使用 Google 授權，請到設定頁重新連結。`,
    }
  }
  return { auth: false, reason: `信箱連線失敗：${text}` }
}
