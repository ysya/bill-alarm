import type { Attachment } from './email/types.js'
import { withTimeout } from './util/timeout.js'

export type PdfAttachment = Pick<Attachment, 'filename' | 'data'>

async function parsePdf(buffer: Buffer, password?: string): Promise<string> {
  const mupdf = await import('mupdf')
  const doc = mupdf.Document.openDocument(buffer, 'application/pdf')
  if (doc.needsPassword()) {
    if (!password || !doc.authenticatePassword(password)) {
      throw new Error('PDF 密碼錯誤或未提供密碼')
    }
  }
  if (doc.countPages() === 0) throw new Error('PDF 沒有頁面')
  const pages: string[] = []
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i)
    const text = page.toStructuredText('preserve-whitespace').asText()
    pages.push(text)
  }
  return pages.join('\n')
}

/**
 * Extract text content from a PDF buffer, optionally decrypting with a password.
 */
export async function extractPdfText(pdfBuffer: Buffer, password?: string): Promise<string | null> {
  try {
    const text = await withTimeout(parsePdf(pdfBuffer, password), 30_000, 'PDF 解析')
    return text.trim() || null
  } catch (e) {
    const msg = (e as Error).message
    if (msg.includes('password') || msg.includes('encrypt')) {
      throw new Error(`PDF 密碼錯誤或未提供密碼: ${msg}`)
    }
    throw new Error(`PDF 解析失敗: ${msg}`)
  }
}

/**
 * Decrypt a PDF buffer using mupdf WASM, returning an unencrypted PDF buffer.
 * If no password is needed, returns the original buffer.
 */
export async function decryptPdf(pdfBuffer: Buffer, password?: string): Promise<Buffer> {
  const mupdf = await import('mupdf')
  const doc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf')
  if (doc.needsPassword()) {
    if (!password || !doc.authenticatePassword(password)) {
      throw new Error('PDF 密碼錯誤或未提供密碼')
    }
  }
  const pdf = doc.asPDF()
  if (!pdf) return pdfBuffer
  const output = pdf.saveToBuffer('decrypt,compress')
  return Buffer.from(output.asUint8Array())
}

/**
 * Extract PDF files from a ZIP buffer.
 */
export async function extractPdfsFromZip(zipBuffer: Buffer, onEntryError?: () => void): Promise<PdfAttachment[]> {
  const { default: AdmZip } = await import('adm-zip')
  const zip = new AdmZip(zipBuffer)
  const pdfs: PdfAttachment[] = []

  for (const entry of zip.getEntries()) {
    if (/\.pdf$/i.test(entry.entryName) && !entry.isDirectory) {
      try {
        pdfs.push({ filename: entry.entryName, data: entry.getData() })
      } catch (error) {
        if (!onEntryError) throw error
        onEntryError()
      }
    }
  }

  return pdfs
}

/**
 * Collect PDFs in delivery order, preserving direct and archived filenames.
 */
export async function collectEmailPdfs(
  attachments: Attachment[],
  onZipError?: () => void,
): Promise<PdfAttachment[]> {
  const pdfs: PdfAttachment[] = []

  for (const att of attachments) {
    if (att.contentType === 'application/pdf' || /\.pdf$/i.test(att.filename)) {
      pdfs.push(att)
    } else if (att.contentType === 'application/zip' || /\.zip$/i.test(att.filename)) {
      try {
        const extracted = await extractPdfsFromZip(att.data, onZipError)
        for (const pdf of extracted) pdfs.push(pdf)
      } catch {
        onZipError?.()
      }
    }
  }

  return pdfs
}
