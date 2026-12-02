import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleTranscriptions, type GatewayHooks } from '../../../packages/backend/convex/lib/gatewayCore'

/** 2 s of syllable-like tone, so the no-speech checks keep the words. */
function wav(): Uint8Array {
  const n = 32000
  const out = new Uint8Array(44 + n * 2)
  const v = new DataView(out.buffer)
  const tag = (o: number, t: string) => [...t].forEach((c, i) => (out[o + i] = c.charCodeAt(0)))
  tag(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(8000 * Math.abs(Math.sin((Math.PI * 4 * i) / 16000)) * Math.sin(i / 8)), true)
  return out
}

const env = {
  MURMUR_INFERENCE_STT_URL: 'https://infer.test/v1',
  MURMUR_INFERENCE_STT_KEY: 'k',
  MURMUR_INFERENCE_STT_MODEL: 'transcribe-1',
  MURMUR_INFERENCE_STT_FAST_MODEL: 'murmur-fast-transcribe',
  MURMUR_INFERENCE_STT_HEDGE_MODEL: 'murmur-hedge-transcribe',
  MURMUR_INFERENCE_STT_RELEASE_FAST: 'on',
  MURMUR_INFERENCE_HEDGE_MS: '60'
}
const hooks = {
  env,
  access: async () => 'active',
  authorize: async () => ({ ok: true, userId: 'u', plan: 'free', planState: 'active', paused: null, provider: { failures: 0, openForSec: null } }),
  record: async () => {},
  providerFailed: async () => ({ failures: 0, openForSec: null }),
  providerRecovered: async () => {}
} as unknown as GatewayHooks

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ok = (text: string) => new Response(JSON.stringify({ text, segments: [{ text, start: 0, end: 2, no_speech_prob: 0.01, avg_logprob: -0.1, compression_ratio: 1.2 }] }), { headers: { 'content-type': 'application/json' } })

function release(): Request {
  const f = new FormData()
  f.append('file', new Blob([wav() as BlobPart], { type: 'audio/wav' }), 'a.wav')
  f.append('model', 'murmur-transcribe')
  f.append('response_format', 'verbose_json')
  return new Request('https://w.test/v1/audio/transcriptions', { method: 'POST', headers: { 'x-murmur-tier': 'release' }, body: f })
}

afterEach(() => vi.unstubAllGlobals())

describe('release hedge', () => {
  it.each([
    ['an unknown alias', () => new Response('{"error":{"message":"model murmur-hedge-transcribe not found"}}', { status: 404 })],
    ['a 429', () => new Response('{"error":"rate limited"}', { status: 429 })],
    ['a 503', () => new Response('{"error":"All audio routes failed"}', { status: 503 })],
    ['a network error', () => { throw new TypeError('fetch failed') }]
  ])('falls through to the fast answer when the hedge returns %s', async (_name, hedge) => {
    const models: string[] = []
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      const model = String((init?.body as FormData).get('model'))
      models.push(model)
      if (model === 'murmur-hedge-transcribe') return hedge()
      await sleep(200) // slower than the 60 ms hedge delay, so the hedge fires
      return ok('hello from the fast model')
    })
    const started = Date.now()
    const res = await handleTranscriptions(hooks, { subject: 'u' }, release())
    const ms = Date.now() - started
    expect(res.status).toBe(200)
    expect(((await res.json()) as { text: string }).text).toContain('hello from the fast model')
    expect(models).toEqual(['murmur-fast-transcribe', 'murmur-hedge-transcribe'])
    // Not slowed: done when the primary answers, not after any extra request.
    expect(ms).toBeLessThan(600)
  })

  it('uses the hedge alias when the primary is slow and the hedge answers', async () => {
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      const model = String((init?.body as FormData).get('model'))
      if (model === 'murmur-hedge-transcribe') return ok('hello from the hedge')
      await sleep(400)
      return ok('late')
    })
    const res = await handleTranscriptions(hooks, { subject: 'u' }, release())
    expect(((await res.json()) as { text: string }).text).toContain('hello from the hedge')
  })

  it('points the deployed hedge at murmur-hedge-transcribe', async () => {
    const { readFileSync } = await import('node:fs')
    const raw = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
    expect(raw).toMatch(/"MURMUR_INFERENCE_STT_HEDGE_MODEL": "murmur-hedge-transcribe"/)
  })
})
