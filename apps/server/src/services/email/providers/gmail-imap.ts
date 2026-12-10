import { createHash } from 'node:crypto'
import { ImapFlow, type ImapFlowOptions, type MailboxLockObject, type SearchObject } from 'imapflow'
import { simpleParser } from 'mailparser'
import { getSetting, KEYS } from '@/services/settings.js'
import { describeMailboxError } from '../errors.js'
import type {
  EmailProvider,
  EmailMessage,
  EmailSession,
  MessageRef,
  SearchCriteria,
  VerifyResult,
  Attachment,
} from '../types.js'

export interface GmailImapConfig {
  host: string
  port: number
  user: string
  password: string
}

/** Gmail's IMAP servers accept the non-standard `gmailraw` (X-GM-RAW) search
 *  extension; every other host must get a standard IMAP SearchObject instead. */
function isGmailHost(host: string): boolean {
  const h = host.toLowerCase()
  return h === 'imap.gmail.com' || h.endsWith('.gmail.com')
}

// IMAP UIDs are scoped to a folder. Keep All Mail IDs distinct from legacy
// unprefixed INBOX UIDs so unrelated emails cannot collide in scan dedup.
const ALL_MAIL_ID_PREFIX = 'gmail-all:'

export class GmailImapProvider implements EmailProvider {
  readonly name = 'gmail-imap'

  constructor(private config: GmailImapConfig) {}

  private buildOptions(): ImapFlowOptions {
    return {
      host: this.config.host,
      port: this.config.port,
      secure: this.config.port === 993,
      auth: { user: this.config.user, pass: this.config.password },
      logger: false,
    }
  }

  async verify(): Promise<VerifyResult> {
    const client = new ImapFlow(this.buildOptions())
    try {
      await client.connect()
      return { ok: true, email: this.config.user }
    } catch (e) {
      return { ok: false, error: describeMailboxError(e).reason }
    } finally {
      try { await client.logout() } catch { /* ignore */ }
    }
  }

  private async buildGmailSearch(criteria: SearchCriteria): Promise<SearchObject> {
    // The structured IMAP clauses enforce the per-bank pairs. Only the optional
    // operator setting needs Gmail's raw search language.
    const query = this.buildImapSearch(criteria)
    const extra = (await getSetting(KEYS.SCAN_GMAIL_QUERY_EXTRA))?.trim()
    return extra ? { ...query, gmailraw: extra } : query
  }

  private buildImapSearch(criteria: SearchCriteria): SearchObject {
    const since = new Date(Date.now() - criteria.sinceDays * 86_400_000)
    return criteria.banks.length === 1
      ? { since, ...criteria.banks[0] }
      : { since, or: criteria.banks }
  }

  async withSession<T>(fn: (session: EmailSession) => Promise<T>): Promise<T> {
    return this.withMailboxSession(fn, 'scan')
  }

  private async withMailboxSession<T>(
    fn: (session: EmailSession) => Promise<T>,
    scope: 'scan' | 'legacy-inbox',
  ): Promise<T> {
    const client = new ImapFlow(this.buildOptions())
    await client.connect()
    const gmail = isGmailHost(this.config.host)
    const allMail = gmail && scope === 'scan'
    let lock: MailboxLockObject | undefined
    try {
      let mailboxPath = 'INBOX'
      if (allMail) {
        // Gmail localizes folder names; discover All Mail by its special-use
        // flag instead of hardcoding "[Gmail]/All Mail". This includes archives.
        const mailboxes = await client.list()
        const mailbox = mailboxes.find((entry) => entry.specialUse === '\\All')
        if (!mailbox) {
          throw new Error('找不到 Gmail All Mail（所有郵件）資料夾，請檢查 Gmail 的 IMAP 資料夾設定')
        }
        mailboxPath = mailbox.path
      }
      lock = await client.getMailboxLock(mailboxPath, { readOnly: true })
      const uidValidity = client.mailbox && client.mailbox.uidValidity
      const mailboxKey = uidValidity
        ? createHash('sha256').update(JSON.stringify([
            this.config.host.toLowerCase(), this.config.port, this.config.user, mailboxPath, uidValidity.toString(),
          ])).digest('hex')
        : undefined
      const toRefs = (uids: number[] | false): MessageRef[] =>
        uids === false ? [] : uids.map((u) => ({ id: `${allMail ? ALL_MAIL_ID_PREFIX : ''}${u}` }))

      const session: EmailSession = {
        mailboxKey,
        search: async (criteria: SearchCriteria) => {
          const query = gmail ? await this.buildGmailSearch(criteria) : this.buildImapSearch(criteria)
          const uids = await client.search(query, { uid: true })
          return toRefs(uids)
        },
        // Gmail-only debug escape hatch — only meaningful (and only supported by
        // the server) when actually talking to Gmail's IMAP extension.
        ...(gmail ? {
          searchRaw: async (q: string) => {
            const uids = await client.search({ gmailraw: q }, { uid: true })
            return toRefs(uids)
          },
        } : {}),
        fetch: async (ref: MessageRef) => {
          if (ref.id.startsWith(ALL_MAIL_ID_PREFIX) !== allMail) return null
          const uid = allMail ? ref.id.slice(ALL_MAIL_ID_PREFIX.length) : ref.id
          if (!/^[1-9]\d{0,9}$/.test(uid) || Number(uid) > 0xffffffff) return null
          const msg = await client.fetchOne(uid, { source: true }, { uid: true })
          if (!msg || !msg.source || msg.uid !== Number(uid)) return null

          const parsed = await simpleParser(msg.source)
          const attachments: Attachment[] = (parsed.attachments ?? []).map((a) => ({
            filename: a.filename ?? 'attachment',
            contentType: a.contentType ?? 'application/octet-stream',
            data: a.content,
          }))

          const text = parsed.text ?? ''
          const html = typeof parsed.html === 'string' ? parsed.html : ''
          return {
            id: ref.id,
            subject: parsed.subject ?? '',
            from: parsed.from?.text ?? '',
            fromAddress: parsed.from?.value.length === 1 ? parsed.from.value[0].address ?? '' : '',
            date: parsed.date ?? null,
            text,
            html,
            snippet: (text || html.replace(/<[^>]+>/g, ' ')).slice(0, 500),
            attachments,
          }
        },
      }
      return await fn(session)
    } finally {
      lock?.release()
      try { await client.logout() } catch { /* ignore */ }
    }
  }

  async fetchOne(id: string): Promise<EmailMessage | null> {
    // Existing saved/debug IDs still refer to INBOX, while new Gmail IDs carry
    // their All Mail scope across separate sessions (e.g. Parser Lab lookups).
    const scope = id.startsWith(ALL_MAIL_ID_PREFIX) ? 'scan' : 'legacy-inbox'
    return this.withMailboxSession((s) => s.fetch({ id }), scope)
  }
}
