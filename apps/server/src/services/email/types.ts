export interface MessageRef {
  /** Opaque provider ID; may include a mailbox scope rather than just a UID. */
  id: string
}

export interface Attachment {
  filename: string
  contentType: string
  data: Buffer
}

export interface EmailMessage {
  id: string
  subject: string
  from: string
  /** The parsed mailbox address, excluding the untrusted display name. */
  fromAddress: string
  date: Date | null
  text: string
  html: string
  snippet: string
  attachments: Attachment[]
}

export interface SearchCriteria {
  /** Match each configured bank's sender and subject together. */
  banks: { from: string; subject: string }[]
  sinceDays: number
}

export interface VerifyResult {
  ok: boolean
  email?: string
  error?: string
}

export interface EmailSession {
  /** Identifies the account, selected folder and its UIDVALIDITY across sessions. */
  readonly mailboxKey?: string
  search(criteria: SearchCriteria): Promise<MessageRef[]>
  /** Gmail-only debug escape hatch (raw `gmailraw`/X-GM-RAW query). Undefined on
   *  non-Gmail providers/hosts — callers must feature-detect before use. */
  searchRaw?(query: string): Promise<MessageRef[]>
  fetch(ref: MessageRef): Promise<EmailMessage | null>
}

export interface EmailProvider {
  readonly name: string
  verify(): Promise<VerifyResult>
  /** Opens a session, runs `fn` while the underlying connection stays open, then tears down. */
  withSession<T>(fn: (session: EmailSession) => Promise<T>): Promise<T>
  /** Convenience for one-off lookups (e.g. debug routes). Opens its own session. */
  fetchOne(id: string): Promise<EmailMessage | null>
}

export type EmailProviderName = 'gmail-imap' | 'gmail-api'
