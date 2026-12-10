import { simpleParser } from 'mailparser'
import type { Attachment, EmailMessage } from './types.js'

/** Turn a raw RFC 822 message into our EmailMessage — shared by every provider
 *  so IMAP and the Gmail API produce byte-identical results for the same mail. */
export async function parseRawEmail(id: string, source: Buffer): Promise<EmailMessage> {
  const parsed = await simpleParser(source)
  const attachments: Attachment[] = (parsed.attachments ?? []).map((a) => ({
    filename: a.filename ?? 'attachment',
    contentType: a.contentType ?? 'application/octet-stream',
    data: a.content,
  }))

  const text = parsed.text ?? ''
  const html = typeof parsed.html === 'string' ? parsed.html : ''
  return {
    id,
    subject: parsed.subject ?? '',
    from: parsed.from?.text ?? '',
    fromAddress: parsed.from?.value.length === 1 ? parsed.from.value[0].address ?? '' : '',
    date: parsed.date ?? null,
    text,
    html,
    snippet: (text || html.replace(/<[^>]+>/g, ' ')).slice(0, 500),
    attachments,
  }
}
