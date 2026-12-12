import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { handle, type Env } from '../src/index'
import { resetJwksCache, verifyClerkToken } from '../src/clerk'
import { resetModelHealth } from '../../../packages/backend/convex/lib/upstream'
import { GRANT_TTL_MS, grantFor, pendingUsage, queueUsage, resetState, setGrantCache, type Grant } from '../src/state'

const ISSUER = 'https://clerk.example.test'
const SITE = 'https://convex.example.test'
const SECRET = 's'.repeat(40)

let keys: CryptoKeyPair
let jwk: JsonWebKey

const b64url = (bytes: Uint8Array | string): string => {
  const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
  let bin = ''
  for (const b of raw) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function token(claims: Record<string, unknown>, kid = 'k1'): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const head = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }))
  const body = b64url(JSON.stringify({ iss: ISSUER, aud: 'convex', sub: 'user_ada', exp: now + 60, email: 'ada@example.com', ...claims }))
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${head}.${body}`))
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`
}

const env: Env = {
  CLERK_JWT_ISSUER_DOMAIN: ISSUER,
  CONVEX_SITE_URL: SITE,
  MURMUR_WORKER_SECRET: SECRET,
  MURMUR_INFERENCE_STT_URL: 'https://stt.example.test/v1',
  MURMUR_INFERENCE_STT_KEY: 'sk-stt',
  MURMUR_INFERENCE_STT_MODEL: 'whisper-large-v3-turbo',
  MURMUR_INFERENCE_LLM_URL: 'https://llm.example.test/v1',
  MURMUR_INFERENCE_LLM_KEY: 'sk-llm',
  MURMUR_INFERENCE_LLM_MODEL: 'openai/gpt-oss-20b'
}

interface Call {
  url: string
  init?: RequestInit
}
let calls: Call[]
let grant: unknown
let waits: Promise<unknown>[]
const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input)
  calls.push({ url, init })
  if (url === `${ISSUER}/.well-known/jwks.json`) return json({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] })
  if (url === `${SITE}/worker/grant`) return json(grant)
  if (url === `${SITE}/worker/usage`) return json({ recorded: 1, dropped: 0 })
  if (url === 'https://stt.example.test/v1/audio/transcriptions') return json({ text: 'hello there world', duration: 2 })
  if (url === 'https://llm.example.test/v1/chat/completions')
    return json({ choices: [{ message: { content: 'Hello there, world.' }, finish_reason: 'stop' }], usage: { total_tokens: 42 } })
  return new Response('not found', { status: 404 })
})

function wav(seconds: number): Uint8Array {
  const rate = 16000
  const data = seconds * rate * 2
  const out = new Uint8Array(44 + data)
  const v = new DataView(out.buffer)
  const tag = (at: number, s: string) => [...s].forEach((c, i) => (out[at + i] = c.charCodeAt(0)))
  tag(0, 'RIFF'); v.setUint32(4, 36 + data, true); tag(8, 'WAVE'); tag(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, data, true)
  return out
}

async function sttRequest(auth: string): Promise<Request> {
  const form = new FormData()
  form.append('file', new Blob([wav(2) as BlobPart], { type: 'audio/wav' }), 'audio.wav')
  form.append('model', 'murmur-transcribe')
  return new Request('https://w.test/v1/audio/transcriptions', { method: 'POST', headers: { authorization: auth }, body: form })
}

const PRO = { ok: true, plan: 'pro', planState: 'trial', stt: null, llm: null, format: { refusal: null, paused: null } }

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair
  jwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
})

beforeEach(() => {
  calls = []
  waits = []
  grant = PRO
  resetState()
  resetModelHealth()
  setGrantCache(null)
  resetJwksCache()
  vi.stubGlobal('fetch', fetcher)
})

afterEach(() => vi.unstubAllGlobals())

describe('Clerk token verification', () => {
  it('accepts a valid token and rejects foreign, expired or tampered ones', async () => {
    const good = await token({})
    expect(await verifyClerkToken(`Bearer ${good}`, ISSUER, fetcher)).toEqual({ subject: 'user_ada', email: 'ada@example.com', emailVerified: undefined })
    expect(await verifyClerkToken(`Bearer ${await token({ iss: 'https://evil.test' })}`, ISSUER, fetcher)).toBeNull()
    expect(await verifyClerkToken(`Bearer ${await token({ aud: 'other' })}`, ISSUER, fetcher)).toBeNull()
    expect(await verifyClerkToken(`Bearer ${await token({ exp: 1 })}`, ISSUER, fetcher)).toBeNull()
    expect(await verifyClerkToken(`Bearer ${await token({}, 'unknown')}`, ISSUER, fetcher)).toBeNull()
    const [h] = good.split('.')
    const forged = `${h}.${b64url(JSON.stringify({ iss: ISSUER, aud: 'convex', sub: 'user_bob', exp: 9e9 }))}.${good.split('.')[2]}`
    expect(await verifyClerkToken(`Bearer ${forged}`, ISSUER, fetcher)).toBeNull()
    expect(await verifyClerkToken(null, ISSUER, fetcher)).toBeNull()
    expect(await verifyClerkToken('Bearer not.a.jwt', ISSUER, fetcher)).toBeNull()
    expect(await verifyClerkToken(`Bearer ${await token({ azp: '' })}`, ISSUER, fetcher)).toBeNull()
    expect((await verifyClerkToken(`Bearer ${await token({ azp: 'https://desktop' })}`, ISSUER, fetcher))?.subject).toBe('user_ada')
  })
})

describe('Convex bypass', () => {
  function down(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === `${SITE}/worker/grant`) return new Response('down', { status: 500 })
      return fetcher(input, init)
    }) as typeof fetch
  }

  it('refuses transcription when Convex is down and the user is not allowlisted', async () => {
    const fetchDown = down()
    vi.stubGlobal('fetch', fetchDown)
    const res = await handle(await sttRequest(`Bearer ${await token({})}`), env, ctx, fetchDown)
    expect(res.status).toBe(503)
  })

  it('transcribes an allowlisted user from the Clerk token when Convex returns 500', async () => {
    const fetchDown = down()
    vi.stubGlobal('fetch', fetchDown)
    const res = await handle(
      await sttRequest(`Bearer ${await token({})}`),
      { ...env, BYPASS_ALLOWED_USERS: 'someone_else, user_ada' },
      ctx,
      fetchDown
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ text: 'hello there world' })
    expect(calls.some((c) => c.url.includes('stt.example.test'))).toBe(true)
  })

  it('stops an allowlisted user who is over the bypass rate limit', async () => {
    const fetchDown = down()
    vi.stubGlobal('fetch', fetchDown)
    const limited: Env = {
      ...env,
      BYPASS_ALLOWED_USERS: 'user_ada',
      BYPASS_RATE_LIMIT: { limit: async () => ({ success: false }) }
    }
    const res = await handle(await sttRequest(`Bearer ${await token({})}`), limited, ctx, fetchDown)
    expect(res.status).toBe(503)
    expect(calls.some((c) => c.url.includes('stt.example.test'))).toBe(false)
  })

  it('counts a later request in the same grant window against the bypass rate limit', async () => {
    const fetchDown = down()
    vi.stubGlobal('fetch', fetchDown)
    let hits = 0
    const limited: Env = {
      ...env,
      BYPASS_ALLOWED_USERS: 'user_ada',
      BYPASS_RATE_LIMIT: { limit: async () => ({ success: ++hits < 2 }) }
    }
    const auth = `Bearer ${await token({})}`
    expect((await handle(await sttRequest(auth), limited, ctx, fetchDown)).status).toBe(200)
    expect((await handle(await sttRequest(auth), limited, ctx, fetchDown)).status).toBe(503)
    expect(hits).toBe(2)
  })
})

describe('JWKS refetch', () => {
  it('does not refetch the JWKS for every forged key id', async () => {
    expect(await verifyClerkToken(`Bearer ${await token({})}`, ISSUER, fetcher)).not.toBeNull()
    for (let i = 0; i < 5; i++) {
      expect(await verifyClerkToken(`Bearer ${await token({}, `forged-${i}`)}`, ISSUER, fetcher)).toBeNull()
    }
    expect(calls.filter((c) => c.url.endsWith('/.well-known/jwks.json'))).toHaveLength(1)
  })
})

describe('gateway routes', () => {
  it('refuses without a session and when unconfigured', async () => {
    const res = await handle(new Request('https://w.test/v1/models'), env, ctx, fetcher)
    expect(res.status).toBe(401)
    const off = await handle(new Request('https://w.test/v1/models'), { ...env, MURMUR_WORKER_SECRET: '' }, ctx, fetcher)
    expect(off.status).toBe(503)
  })

  it('transcribes without asking Convex per request and batches usage', async () => {
    const auth = `Bearer ${await token({})}`
    for (let i = 0; i < 3; i++) {
      const res = await handle(await sttRequest(auth), env, ctx, fetcher)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ text: 'hello there world' })
    }
    expect(calls.filter((c) => c.url.endsWith('/worker/grant'))).toHaveLength(1)
    expect(calls.filter((c) => c.url.endsWith('/worker/usage'))).toHaveLength(0)
    expect(GRANT_TTL_MS).toBe(5 * 60_000)
    expect(pendingUsage()).toBe(3)
    const upstream = calls.find((c) => c.url.includes('stt.example.test'))!
    expect((upstream.init?.headers as Record<string, string>).authorization).toBe('Bearer sk-stt')
    expect(waits).toHaveLength(1) // one delayed flush for the whole batch
  })

  it('formats through the text engine and applies refusals from the grant', async () => {
    const auth = `Bearer ${await token({})}`
    const body = JSON.stringify({ transcript: 'hello there world', context: { category: 'other', tone: 'neutral' } })
    const res = await handle(new Request('https://w.test/v1/format', { method: 'POST', headers: { authorization: auth }, body }), env, ctx, fetcher)
    expect(res.status).toBe(200)
    const out = (await res.json()) as { text: string; model: string }
    expect(out.model).toBe('murmur-format')
    expect(typeof out.text).toBe('string')

    resetState()
    grant = { ok: false, denied: 'private_testing' }
    const denied = await handle(await sttRequest(auth), env, ctx, fetcher)
    expect(denied.status).toBe(429)
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('private_testing')
  })

  it('reuses a grant another isolate cached, without calling Convex again', async () => {
    const store = new Map<string, { at: number; grant: Grant }>()
    setGrantCache({
      async get(subject) {
        return store.get(subject) ?? null
      },
      async set(subject, entry) {
        store.set(subject, entry)
      }
    })
    const link = { siteUrl: SITE, secret: SECRET, fetcher }
    const identity = { subject: 'user_ada', email: 'ada@example.com' }
    await grantFor(link, identity)
    resetState()
    await grantFor(link, identity)
    expect(calls.filter((c) => c.url.endsWith('/worker/grant'))).toHaveLength(1)
    setGrantCache(null)
  })

  it('answers 503 when Convex cannot be reached for the grant', async () => {
    const auth = `Bearer ${await token({})}`
    const broken = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/worker/grant') ? new Response('down', { status: 500 }) : fetcher(input, init)
    )
    const res = await handle(await sttRequest(auth), env, ctx, broken as typeof fetch)
    expect(res.status).toBe(503)
  })
})

describe('usage buffer', () => {
  it('asks for a send when full', () => {
    const now = Date.now()
    expect(queueUsage({ clerkId: 'a', kind: 'stt', at: now }, now)).toBe('later')
    expect(queueUsage({ clerkId: 'a', kind: 'stt', at: now }, now)).toBe('none')
    let last = 'none'
    for (let i = 0; i < 30; i++) last = queueUsage({ clerkId: 'a', kind: 'llm', at: now }, now)
    expect(last).toBe('now')
    expect(GRANT_TTL_MS).toBeGreaterThan(0)
  })
})

describe('one-call release and prewarm', () => {
  async function releaseRequest(auth: string, extra: Record<string, string>): Promise<Request> {
    const form = new FormData()
    form.append('file', new Blob([wav(2) as BlobPart], { type: 'audio/wav' }), 'audio.wav')
    form.append('model', 'murmur-transcribe')
    for (const [k, v] of Object.entries(extra)) form.append(k, v)
    return new Request('https://w.test/v1/dictate/release', { method: 'POST', headers: { authorization: auth }, body: form })
  }

  it('transcribes and formats a short tail with rules, no model call', async () => {
    const auth = `Bearer ${await token({})}`
    const res = await handle(await releaseRequest(auth, { format: JSON.stringify({ context: {} }) }), env, ctx, fetcher)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { transcript: string; rules: boolean; format: { text: string } }
    expect(body.transcript).toBe('hello there world')
    expect(body.rules).toBe(true)
    expect(body.format.text.toLowerCase()).toContain('hello there world')
    expect(calls.some((c) => c.url.includes('llm.example.test'))).toBe(false)
  })

  it('finishes the text on the server when an Ephemeris client asks', async () => {
    const auth = `Bearer ${await token({})}`
    const format = { context: { category: 'chat' }, finish: { trailingSpace: true, snippets: [{ trigger: 'world', content: 'everyone' }] } }
    const res = await handle(await releaseRequest(auth, { format: JSON.stringify(format) }), env, ctx, fetcher)
    const body = (await res.json()) as { finished?: { text: string; stages: string[] } }
    expect(body.finished?.text.toLowerCase()).toBe('hello there everyone ')
    expect(body.finished?.stages).toContain('snippets')
  })

  it('joins the pieces formatted while recording and finishes the whole dictation in the release', async () => {
    const auth = `Bearer ${await token({})}`
    const format = { context: { category: 'chat' }, finish: { trailingSpace: true, snippets: [{ trigger: 'world', content: 'everyone' }] } }
    const join = { parts: ['I wanted to say', 'and then'], continues: [true, true] }
    const res = await handle(await releaseRequest(auth, { format: JSON.stringify(format), join: JSON.stringify(join) }), env, ctx, fetcher)
    const body = (await res.json()) as { format: { text: string }; whole?: { joined: string; text: string } }
    expect(body.whole?.joined.toLowerCase()).toContain('i wanted to say')
    expect(body.whole?.joined.toLowerCase()).toContain('hello there world')
    expect(body.whole?.text.toLowerCase()).toContain('hello there everyone')
    expect(body.whole?.text.endsWith(' ')).toBe(true)
  })

  it('answers without a whole text when no join is sent or it is malformed', async () => {
    const auth = `Bearer ${await token({})}`
    const format = { context: {}, finish: { trailingSpace: false } }
    const extras: Record<string, string>[] = [{}, { join: 'not json' }, { join: JSON.stringify({ parts: [1] }) }]
    for (const extra of extras) {
      const res = await handle(await releaseRequest(auth, { format: JSON.stringify(format), ...extra }), env, ctx, fetcher)
      expect(((await res.json()) as { whole?: unknown }).whole).toBeUndefined()
    }
  })

  it('finishes a text on its own at /v1/finish, and only for a signed-in caller', async () => {
    const auth = `Bearer ${await token({})}`
    const body = JSON.stringify({ text: 'Say hi to the team world', context: { category: 'chat' }, finish: { trailingSpace: false, snippets: [{ trigger: 'world', content: 'everyone' }] } })
    const res = await handle(new Request('https://w.test/v1/finish', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body }), env, ctx, fetcher)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { text: string }).text).toBe('Say hi to the team everyone')
    const anon = await handle(new Request('https://w.test/v1/finish', { method: 'POST', body }), env, ctx, fetcher)
    expect(anon.status).toBe(401)
  })

  it('answers no finished text to a client that does not ask (Murmur)', async () => {
    const auth = `Bearer ${await token({})}`
    const res = await handle(await releaseRequest(auth, { format: JSON.stringify({ context: {} }) }), env, ctx, fetcher)
    expect('finished' in ((await res.json()) as object)).toBe(false)
  })

  it('joins onto a prefix and answers without format when none is asked', async () => {
    const auth = `Bearer ${await token({})}`
    const res = await handle(await releaseRequest(auth, { prefix: 'And I said' }), env, ctx, fetcher)
    const body = (await res.json()) as { transcript: string; format: unknown }
    expect(body.transcript).toBe('And I said hello there world')
    expect(body.format).toBeNull()
  })

  it('prewarm answers 204 at once and warms the grant', async () => {
    const auth = `Bearer ${await token({})}`
    const res = await handle(new Request('https://w.test/v1/warm', { headers: { authorization: auth } }), env, ctx, fetcher)
    expect(res.status).toBe(204)
    await Promise.all(waits)
    expect(calls.filter((c) => c.url.endsWith('/worker/grant'))).toHaveLength(1)
  })
})

describe('Ephemeris agent messages', () => {
  const agentEnv: Env = { ...env, EPHEMERIS_ANTHROPIC_API_KEY: 'sk-ant-test' }
  const anthropic = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (String(input) === 'https://api.anthropic.com/v1/messages') {
      calls.push({ url: String(input), init })
      return json({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'file_note', input: { text: 'hi' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 30, output_tokens: 12 }
      })
    }
    return fetcher(input, init)
  })
  const body = {
    model: 'some-client-model',
    max_tokens: 999_999,
    messages: [{ role: 'user', content: 'note hi' }],
    tools: [{ name: 'file_note', description: 'File a note', input_schema: { type: 'object' } }],
    tool_choice: { type: 'auto' },
    sneaky: 'dropped'
  }
  const req = (auth: string, b: unknown = body): Request =>
    new Request('https://w.test/v1/messages', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify(b) })

  it('needs a session and a configured key', async () => {
    expect((await handle(req(''), agentEnv, ctx, anthropic as typeof fetch)).status).toBe(401)
    const auth = `Bearer ${await token({})}`
    const off = await handle(req(auth), { ...env, MURMUR_INFERENCE_LLM_URL: "" }, ctx, anthropic as typeof fetch)
    expect(off.status).toBe(503)
    expect(calls.some((c) => c.url.includes('anthropic'))).toBe(false)
  })

  it('passes tools through with the server key, caps max_tokens and records usage', async () => {
    const auth = `Bearer ${await token({})}`
    const res = await handle(req(auth), agentEnv, ctx, anthropic as typeof fetch)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'file_note' }] })
    const up = calls.find((c) => c.url.includes('anthropic'))!
    const headers = up.init?.headers as Record<string, string>
    expect(headers['x-api-key']).toBe('sk-ant-test')
    expect(headers.authorization).toBeUndefined()
    const sent = JSON.parse(String(up.init?.body)) as Record<string, unknown>
    expect(sent.tools).toEqual(body.tools)
    expect(sent.tool_choice).toEqual(body.tool_choice)
    expect(sent.max_tokens).toBe(16_384)
    expect(sent.sneaky).toBeUndefined()
    expect(sent.model).toBe("claude-sonnet-5-5") // the server picks; the client asked for another
    expect(pendingUsage()).toBe(1)
  })

  it('applies the account allowance before calling Anthropic', async () => {
    grant = { ok: false, denied: 'private_testing' }
    const auth = `Bearer ${await token({})}`
    const res = await handle(req(auth), agentEnv, ctx, anthropic as typeof fetch)
    expect(res.status).toBe(429)
    expect(calls.some((c) => c.url.includes('anthropic'))).toBe(false)
  })
})

describe('release speech model that is down', () => {
  it('asks the hedge pool first, with no wait, once the fast model failed', async () => {
    const e: Env = { ...env, MURMUR_INFERENCE_STT_FAST_MODEL: 'fast-x', MURMUR_INFERENCE_STT_HEDGE_MODEL: 'riva-x', MURMUR_INFERENCE_STT_RELEASE_FAST: 'on' }
    const models: string[] = []
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url === 'https://stt.example.test/v1/audio/transcriptions') {
        const model = String((init?.body as FormData).get('model'))
        models.push(model)
        if (model === 'fast-x') return json({ error: { message: "All audio routes failed for 'fast-x'." } }, 503)
        return json({ text: 'hello there world', duration: 2 })
      }
      return fetcher(input, init)
    }) as typeof fetch)
    const auth = `Bearer ${await token({})}`
    const first = await handle(await sttRequest(auth), e, ctx)
    expect(first.status).toBe(200)
    expect(models.filter((m) => m === 'fast-x').length).toBeGreaterThanOrEqual(1)
    models.length = 0
    const t = Date.now()
    const second = await handle(await sttRequest(auth), e, ctx)
    expect(second.status).toBe(200)
    expect(models).toEqual(['riva-x'])
    expect(Date.now() - t).toBeLessThan(400)
  })
})
