import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { steadyNoise, readWav } from '../../../packages/backend/convex/lib/timelineAudio'
import { handleTimelineAudio, kvTimelineLimit } from '../src/timeline'

const RATE = 16000
function noise(secs: number, db: number, seed = 7): Int16Array {
  const out = new Int16Array(secs * RATE)
  const amp = 32768 * 10 ** (db / 20) * Math.sqrt(3)
  let x = seed
  for (let i = 0; i < out.length; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    out[i] = Math.round(amp * ((x / 0x7fffffff) * 2 - 1))
  }
  return out
}
const syllables = (secs: number, amp: number): Int16Array =>
  Int16Array.from({ length: secs * RATE }, (_, i) => Math.round(amp * Math.abs(Math.sin((Math.PI * 4 * i) / RATE)) * Math.sin(i / 8)))

function wavOf(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length * 2)
  const v = new DataView(out.buffer)
  const tag = (o: number, t: string) => [...t].forEach((c, i) => (out[o + i] = c.charCodeAt(0)))
  tag(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, RATE, true)
  v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, pcm.length * 2, true)
  pcm.forEach((x, i) => v.setInt16(44 + i * 2, x, true))
  return out
}
const gain = (s: Int16Array, db: number) => s.map((x) => Math.round(x * 10 ** (db / 20)))
function muffle(s: Int16Array): Int16Array {
  const a = Math.exp((-2 * Math.PI * 1000) / 16000)
  let y1 = 0, y2 = 0
  return s.map((x) => ((y1 = (1 - a) * x + a * y1), (y2 = (1 - a) * y1 + a * y2), Math.round(y2 * 0.25)))
}

const identity = { subject: 'user_ada', email: 'ada@example.com' }
const link = { siteUrl: 'https://convex.test', secret: 's'.repeat(40), fetcher: async () => new Response('{}') }
const hooks = {
  env: { MURMUR_INFERENCE_STT_URL: 'https://infer.test/v1', MURMUR_INFERENCE_STT_KEY: 'k', MURMUR_INFERENCE_STT_MODEL: 'transcribe-1', MURMUR_INFERENCE_STT_BG_MODEL: 'murmur-bg-transcribe' },
  access: async () => 'active',
  authorize: async () => ({ ok: true, userId: 'u', plan: 'free', planState: 'active', paused: null, provider: { failures: 0, openForSec: null } }),
  record: async () => undefined,
  providerFailed: async () => ({ failures: 0, openForSec: null }),
  providerRecovered: async () => undefined
} as never

function post(pcm: Int16Array): Request {
  return new Request('https://w.test/v1/timeline/audio?device=desktop:pc&startedAt=2026-12-01T00:00:00Z&endedAt=2026-12-01T00:00:37Z', {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: new Blob([wavOf(pcm).buffer as ArrayBuffer])
  })
}

function memKv() {
  const m = new Map<string, string>()
  return { m, get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v) }
}

afterEach(() => vi.unstubAllGlobals())

describe('timeline steady-noise check', () => {
  it.each([-31, -43])('skips constant %i dB noise without a transcription call', async (db) => {
    const upstream = vi.fn(async () => new Response('{"text":"Thank you."}'))
    vi.stubGlobal('fetch', upstream)
    for (const secs of [22, 37]) {
      const res = await handleTimelineAudio(post(noise(secs, db)), null, link, hooks, identity, kvTimelineLimit(memKv()))
      const body = (await res.json()) as { skipped: boolean; noise?: boolean; speechRatio: number }
      expect(body).toMatchObject({ skipped: true, noise: true })
      // The old speechRatio < 0.02 gate alone would have let it through.
      if (db === -31) expect(body.speechRatio).toBeGreaterThan(0.9)
    }
    expect(upstream).not.toHaveBeenCalled()
  })

  it('still transcribes speech over that floor', async () => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ text: 'we should ship it', segments: [{ text: 'we should ship it', start: 0, end: 5, no_speech_prob: 0.01, avg_logprob: -0.1, compression_ratio: 1.2 }] })))
    vi.stubGlobal('fetch', upstream)
    const voice = syllables(22, 3000)
    const pcm = noise(22, -43).map((x, i) => x + voice[i]!)
    const res = await handleTimelineAudio(post(pcm), null, link, hooks, identity, kvTimelineLimit(memKv()))
    expect(upstream).toHaveBeenCalledTimes(1)
    expect(await res.json()).toMatchObject({ skipped: false })
  })

  // The Nov 27 failure-case recordings, in 22 s and 37 s pieces at normal, -20 dB, -32 dB and
  // muffled levels: none may be taken for noise.
  // Recorded audio is not committed (Murmur #209): set STT_FIXTURES_DIR to the failure-case wavs
  // to run this on real speech. The synthetic check below always runs.
  const fx = process.env.STT_FIXTURES_DIR ?? join(import.meta.dirname, '../eval/fixtures')
  const real = existsSync(fx) ? readdirSync(fx).filter((f) => f.endsWith('.wav')) : []
  it('keeps syllable-shaped speech at normal, -20 dB, -32 dB and muffled levels', () => {
    const v = syllables(37, 8000)
    for (const [name, x] of Object.entries({ normal: v, '-20dB': gain(v, -20), '-32dB': gain(v, -32), muffled: muffle(v) }))
      for (const secs of [22, 37]) expect(steadyNoise(x.subarray(0, secs * RATE), RATE).flat, name).toBe(false)
  })
  it.skipIf(!real.length).each(real.length ? real : ['none'])('keeps every piece of %s, also quiet and muffled', (f) => {
    const { pcm } = readWav(new Uint8Array(readFileSync(join(fx, f))))!
    for (const [name, v] of Object.entries({ normal: pcm, '-20dB': gain(pcm, -20), '-32dB': gain(pcm, -32), muffled: muffle(pcm) }))
      for (const secs of [22, 37])
        for (let at = 0; at + RATE <= v.length; at += secs * RATE)
          expect(steadyNoise(v.subarray(at, at + secs * RATE), RATE).flat, `${name} ${secs}s @${at / RATE}`).toBe(false)
  })
})

describe('timeline hourly cap', () => {
  it('answers 200 skipped+throttled past 60 pieces an hour per account', async () => {
    let calls = 0
    vi.stubGlobal('fetch', async () => (calls++, new Response(JSON.stringify({ text: 'hello there', segments: [{ text: 'hello there', start: 0, end: 2, no_speech_prob: 0.01, avg_logprob: -0.1, compression_ratio: 1.1 }] }))))
    let t = Date.UTC(2026, 11, 1, 10)
    const limit = kvTimelineLimit(memKv(), 60, () => t)
    const speech = syllables(5, 8000)
    for (let i = 0; i < 60; i++) expect((await handleTimelineAudio(post(speech), null, link, hooks, identity, limit)).status).toBe(200)
    expect(calls).toBe(60)
    const over = await handleTimelineAudio(post(speech), null, link, hooks, identity, limit)
    expect(over.status).toBe(200)
    expect(await over.json()).toMatchObject({ skipped: true, throttled: true })
    expect(calls).toBe(60)
    // Another account is not affected, and the next hour starts over.
    await handleTimelineAudio(post(speech), null, link, hooks, { subject: 'user_bob', email: 'b@x.test' }, limit)
    expect(calls).toBe(61)
    t += 3600e3
    await handleTimelineAudio(post(speech), null, link, hooks, identity, limit)
    expect(calls).toBe(62)
  })
})
