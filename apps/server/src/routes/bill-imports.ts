import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { getAuthUser } from './auth.js'
import {
  BillImportError, MAX_UPLOAD_BYTES, confirmBillImport, dismissBillImport, listBillImports, pendingImportPdf, previewManual, previewUpload,
} from '@/services/bill-imports.js'

const app = new Hono()

app.onError((e, c) => {
  if (e instanceof BillImportError) return c.json({ error: e.message }, e.status)
  throw e
})

app.get('/', async c => c.json(await listBillImports(getAuthUser(c).id)))

app.get('/:id/pdf', async c => {
  const bytes = await pendingImportPdf(getAuthUser(c).id, c.req.param('id'))
  return new Response(new Uint8Array(bytes), { headers: {
    'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="statement.pdf"', 'Cache-Control': 'private, no-store',
  } })
})

app.post('/upload', bodyLimit({
  maxSize: MAX_UPLOAD_BYTES + 1024 * 1024, onError: c => c.json({ error: 'PDF 不得超過 10 MiB' }, 413),
}), async c => {
  if (!c.req.header('content-type')?.startsWith('multipart/form-data')) return c.json({ error: '請使用檔案上傳表單' }, 400)
  const form = await c.req.formData().catch(() => null)
  const file = form?.get('file')
  const bankId = form?.get('bankId')
  const password = form?.get('password')
  const pendingId = form?.get('pendingId')
  const version = form?.get('version')
  if (!(file instanceof File) || typeof bankId !== 'string' || !bankId
    || (password != null && (typeof password !== 'string' || password.length > 1024))
    || (pendingId != null && (typeof pendingId !== 'string' || !pendingId || typeof version !== 'string' || !/^[1-9]\d*$/.test(version)))) {
    return c.json({ error: '請提供銀行、PDF 檔案及正確的匯入項目版本' }, 400)
  }
  if (file.size > MAX_UPLOAD_BYTES) return c.json({ error: 'PDF 不得超過 10 MiB' }, 413)
  const row = await previewUpload({
    userId: getAuthUser(c).id, bankId, bytes: Buffer.from(await file.arrayBuffer()),
    password: password ?? undefined, pendingId: pendingId ?? undefined, version: version ? Number(version) : undefined,
  })
  return c.json(row)
})

const versionSchema = z.object({ version: z.number().int().positive() })
const manualSchema = versionSchema.extend({
  amount: z.int32(), minimumPayment: z.int32().nonnegative().optional(),
  dueDate: z.string(), billingPeriod: z.string(),
}).strict()

app.post('/:id/preview', zValidator('json', manualSchema, (result, c) => {
  if (!result.success) return c.json({ error: '請檢查帳期、整數金額與繳款截止日' }, 400)
}), async c => {
  const { version, ...parsed } = c.req.valid('json')
  return c.json(await previewManual(getAuthUser(c).id, c.req.param('id'), version, parsed))
})

app.post('/:id/confirm', zValidator('json', versionSchema, (result, c) => {
  if (!result.success) return c.json({ error: '請提供預覽版本' }, 400)
}), async c => {
  const billId = await confirmBillImport(getAuthUser(c).id, c.req.param('id'), c.req.valid('json').version)
  return c.json({ billId })
})

app.post('/:id/dismiss', async c => {
  const raw = await c.req.text()
  let body: unknown
  try {
    body = raw ? JSON.parse(raw) : {}
  } catch {
    return c.json({ error: '請提供有效的預覽版本' }, 400)
  }
  const parsed = versionSchema.partial().safeParse(body)
  if (!parsed.success) return c.json({ error: '請提供有效的預覽版本' }, 400)
  await dismissBillImport(getAuthUser(c).id, c.req.param('id'), parsed.data.version)
  return c.json({ success: true })
})

export default app
