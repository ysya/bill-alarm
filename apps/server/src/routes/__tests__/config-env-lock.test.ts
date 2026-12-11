import { describe, it, expect, afterEach, vi } from 'vitest'
import { setupTestDb } from '../../services/__tests__/helpers/test-db.js'

setupTestDb()
process.env.LOG_LEVEL = 'silent'

const { default: app } = await import('@/index.js')
const { getSetting, KEYS } = await import('@/services/settings.js')

const setup = await app.request('/api/auth/setup', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'boss', password: 'admin-password' }),
})
const cookie = setup.headers.get('set-cookie')?.split(';')[0] ?? ''

const post = (path: string, body: unknown) => app.request(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: cookie },
  body: JSON.stringify(body),
})

afterEach(() => vi.unstubAllEnvs())

describe('env-locked settings', () => {
  it('status lists env-locked variables', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'from-env')
    vi.stubEnv('OLLAMA_MODEL', 'llama3')
    const body = await (await app.request('/api/config/status', { headers: { Cookie: cookie } })).json()
    expect(body.envLocked).toEqual(expect.arrayContaining(['TELEGRAM_BOT_TOKEN', 'OLLAMA_MODEL']))
    expect(body.envLocked).not.toContain('GEMINI_API_KEY')
  })

  it('refuses to write a setting that env overrides, instead of silently storing a value that is never read', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'from-env')
    const res = await post('/api/config/telegram', { botToken: 'from-ui' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('TELEGRAM_BOT_TOKEN')
  })

  it('LLM form: unchanged env-locked fields are ignored, changed ones are refused, others still save', async () => {
    vi.stubEnv('LLM_PROVIDER', 'ollama')
    const ok = await post('/api/config/llm', { provider: 'ollama', ollamaModel: 'qwen2.5:3b' })
    expect(ok.status).toBe(200)
    expect(await getSetting(KEYS.OLLAMA_MODEL)).toBe('qwen2.5:3b')

    const refused = await post('/api/config/llm', { provider: 'gemini' })
    expect(refused.status).toBe(409)
    expect((await refused.json()).error).toContain('LLM_PROVIDER')
  })
})
