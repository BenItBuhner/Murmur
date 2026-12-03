import { afterEach, describe, expect, it, vi } from 'vitest'

const realFetch = globalThis.fetch
const saved = { ...process.env }

async function load(env: Record<string, string>) {
  vi.resetModules()
  for (const k of Object.keys(process.env)) if (k.startsWith('STT_EVAL')) delete process.env[k]
  Object.assign(process.env, env)
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(init?.body instanceof FormData ? String(init.body.get('model')) : String(input))
    return new Response('{"text":""}')
  }) as typeof fetch
  const exits: number[] = []
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
    exits.push(code)
    throw new Error(`exit ${code}`)
  }) as never)
  const budget = await import('../eval/budget')
  return { budget, calls, exits }
}

const audio = (model: string) => {
  const f = new FormData()
  f.append('model', model)
  return fetch('https://infer.test/v1/audio/transcriptions', { method: 'POST', body: f })
}

afterEach(() => {
  globalThis.fetch = realFetch
  process.env = { ...saved }
  vi.restoreAllMocks()
})

describe('eval budget guard', () => {
  it('points Groq-first speech aliases at the safe alias unless allowed', async () => {
    const { budget } = await load({})
    const env = budget.evalEnv({ MURMUR_INFERENCE_STT_KEY: 'k' })
    expect(env.MURMUR_INFERENCE_STT_FAST_MODEL).toBe('murmur-bg-transcribe')
    expect(env.MURMUR_INFERENCE_STT_MODEL).toBe('murmur-bg-transcribe')
    expect(Object.entries(env).filter(([k, v]) => /STT_\w*MODEL$/.test(k) && budget.GROQ_FIRST.has(v))).toEqual([])
    // An explicit override still wins (and the fetch guard below still refuses it).
    expect(budget.evalEnv({ STT_EVAL_ENV_MURMUR_INFERENCE_STT_FAST_MODEL: 'murmur-fast-transcribe' }).MURMUR_INFERENCE_STT_FAST_MODEL).toBe('murmur-fast-transcribe')
  })

  it('refuses an audio request to a Groq-first alias without allow_groq', async () => {
    const { calls } = await load({})
    await expect(audio('murmur-fast-transcribe')).rejects.toThrow(/Groq-first/)
    await audio('murmur-bg-transcribe')
    expect(calls).toEqual(['murmur-bg-transcribe'])
  })

  it('lets Groq-first aliases through with allow_groq', async () => {
    const { budget, calls } = await load({ STT_EVAL_ALLOW_GROQ: 'true' })
    expect(budget.evalEnv({}).MURMUR_INFERENCE_STT_FAST_MODEL).toBe('murmur-fast-transcribe')
    await audio('murmur-fast-transcribe')
    expect(calls).toEqual(['murmur-fast-transcribe'])
  })

  it('refuses to start over the cap and stops at it mid-run', async () => {
    const { budget, calls, exits } = await load({ STT_EVAL_MAX_UPSTREAM_REQUESTS: '3', STT_EVAL_SPACING_MS: '0' })
    expect(() => budget.plan(4, 'test')).toThrow('exit 2')
    budget.plan(3, 'test')
    for (let i = 0; i < 3; i++) await audio('murmur-bg-transcribe')
    await expect(audio('murmur-bg-transcribe')).rejects.toThrow('exit 3')
    expect(calls).toHaveLength(3)
    expect(exits).toEqual([2, 3])
  })

  it('defaults to a cap of 150 and one request at a time, never more than 2', async () => {
    let b = (await load({})).budget
    expect(b.maxRequests).toBe(150)
    expect(b.concurrency).toBe(1)
    b = (await load({ STT_EVAL_CONCURRENCY: '8' })).budget
    expect(b.concurrency).toBe(2)
  })

  it('leaves other requests alone', async () => {
    const { calls } = await load({ STT_EVAL_MAX_UPSTREAM_REQUESTS: '0' })
    await fetch('https://infer.test/v1/chat/completions', { method: 'POST' })
    expect(calls).toEqual(['https://infer.test/v1/chat/completions'])
  })
})
