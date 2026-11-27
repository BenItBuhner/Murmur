/** Release-path eval; see the comment below the helpers. */
import { appendFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { handleFormat, handleTranscriptions, type GatewayHooks } from '../../../packages/backend/convex/lib/gatewayCore'
import { STT_BASE_PROMPT } from '../../../packages/text-engine/src/dictionary'
import { joinPieces, rawSeamContinues, seamContext, stripEcho } from '../../../packages/text-engine/src/seam'
import { wavPcm16 } from '../../../packages/text-engine/src/no-speech'
import { align } from './score'
import { formatTranscript } from '../../../packages/text-engine/src/format'

/** One 16 kHz mono 16-bit WAV of the clips in a row (their own headers vary: ffmpeg adds LIST). */
function wavOf(parts: Int16Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(44 + n * 2)
  const v = new DataView(out.buffer)
  const tag = (o: number, t: string) => { for (let i = 0; i < 4; i++) out[o + i] = t.charCodeAt(i) }
  tag(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, n * 2, true)
  let o = 44
  for (const p of parts) for (const x of p) { v.setInt16(o, x, true); o += 2 }
  return out
}

const dir = resolve(process.argv[2] ?? '/tmp/stt-eval')
const runs = Number(process.argv[3] ?? 2)
const raw = readFileSync(resolve(import.meta.dirname, '../wrangler.jsonc'), 'utf8')
const vars = (JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')) as { vars: Record<string, string> }).vars
const env: Record<string, string> = { ...vars, MURMUR_INFERENCE_STT_KEY: process.env.MURMUR_INFERENCE_STT_KEY ?? '', MURMUR_INFERENCE_LLM_KEY: process.env.MURMUR_INFERENCE_LLM_KEY ?? '' }
const identity = { subject: 'stt-eval' }
const hooks = {
  env,
  access: async () => 'active',
  authorize: async () => ({ ok: true, userId: 'stt-eval', plan: 'free', planState: 'active', paused: null, provider: { failures: 0, openForSec: null } }),
  record: async () => {},
  providerFailed: async () => ({ failures: 0, openForSec: null }),
  providerRecovered: async () => {}
} as unknown as GatewayHooks
const PIECE_NOTE = 'This transcript is one part of a longer dictation and may stop mid-sentence; if it does, leave the end unpunctuated.'

let failures = 0
async function stt(wav: Uint8Array, prompt: string, tier: string): Promise<string> {
  for (let i = 0; ; i++) {
    try { return await sttOnce(wav, prompt, tier) } catch (e) { failures++; if (i >= 3) throw e; await new Promise((r) => setTimeout(r, 2000 * (i + 1))) }
  }
}
async function sttOnce(wav: Uint8Array, prompt: string, tier: string) {
  const f = new FormData()
  f.append('file', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'audio.wav')
  const fields: Record<string, string> = { model: 'murmur-transcribe', response_format: 'verbose_json', temperature: '0', speed: 'normal', prompt }
  for (const [k, v] of Object.entries(fields)) f.append(k, v)
  f.append('timestamp_granularities[]', 'word'); f.append('timestamp_granularities[]', 'segment')
  const res = await handleTranscriptions(hooks, identity, new Request('https://eval.local/v1/audio/transcriptions', { method: 'POST', headers: { 'x-murmur-tier': tier }, body: f }))
  const body = await res.text()
  if (!res.ok) throw new Error(`stt ${res.status} ${body.slice(0, 150)}`)
  return ((JSON.parse(body) as { text?: string }).text ?? '').trim()
}
async function fmt(transcript: string, precedingText: string | undefined, last: boolean) {
  const context: Record<string, unknown> = { category: 'unknown', ...(precedingText ? { precedingText } : {}), ...(last ? {} : { instructions: PIECE_NOTE }) }
  const res = await handleFormat(hooks, identity, new Request('https://eval.local/v1/format', { method: 'POST', headers: { 'content-type': 'application/json', 'x-murmur-tier': 'background' }, body: JSON.stringify({ transcript, context }) }))
  const b = (await res.json()) as { text?: string; status?: { outcome?: string } }
  return { text: b.text ?? transcript, outcome: b.status?.outcome }
}


/**
 * The release path of a dictation, before and after Nov 27 2026: a short take, and the tail of a
 * streamed long take, formatted by rules only (before) or by the formatting model within the
 * release deadline, rules past it (after). Scores word errors, sentence-shape errors (a capital in
 * the middle of a sentence, which is what a rule-formatted run-on looks like), the format stage's
 * latency and how often the deadline was missed.  npx tsx eval/release.ts /tmp/stt-eval [runs=3]
 */
const DEADLINE_MS = Number(process.env.RELEASE_FORMAT_DEADLINE_MS ?? 1200)
async function fmtRelease(transcript: string, precedingText?: string) {
  const context: Record<string, unknown> = { category: 'unknown', ...(precedingText ? { precedingText } : {}) }
  const t = performance.now()
  const res = await handleFormat(hooks, identity, new Request('https://eval.local/v1/format', { method: 'POST', headers: { 'content-type': 'application/json', 'x-murmur-tier': 'release' }, body: JSON.stringify({ transcript, context }) }))
  const b = (await res.json()) as { text?: string; status?: { outcome?: string } }
  return { text: b.text ?? transcript, outcome: b.status?.outcome ?? `http ${res.status}`, ms: performance.now() - t }
}
async function rules(transcript: string, precedingText?: string) {
  const out = await formatTranscript({ transcript, mode: 'smart', context: { category: 'unknown', dictionary: [], ...(precedingText ? { precedingText } : {}) } } as never, null)
  return out.text
}
/** Capitals that do not start a sentence and are not capitalized in the reference (not names, not "I"). */
function shapeErrors(text: string, ref: string): number {
  const proper = new Set(ref.split(/\s+/).filter((w) => /^[A-Z]/.test(w)).map((w) => w.replace(/\W/g, '').toLowerCase()))
  const words = text.split(/\s+/).filter(Boolean)
  let n = 0
  for (let i = 1; i < words.length; i++) {
    const w = words[i].replace(/^\W+/, '')
    if (!/^[A-Z][a-z]/.test(w)) continue
    if (/[.!?:]["”')]*$/.test(words[i - 1])) continue
    if (proper.has(w.replace(/\W/g, '').toLowerCase())) continue
    n++
  }
  // A take that ends without closing its last sentence.
  if (words.length && !/[.!?]["”')]*$/.test(words[words.length - 1])) n++
  return n
}
const clips = (JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { id: string; file: string; ref: string; kind: string }[]).filter((c) => c.kind.startsWith('test-'))
// LibriSpeech references are upper case: the proper-noun check needs a cased reference, so names
// are taken from the model's own answer across arms instead (a word capitalized mid-sentence by
// every arm is a name).
type Arm = { e: number; n: number; shape: number; words: number; ms: number[]; missed: number; takes: number }
const arms: Record<string, Arm> = {}
const arm = (k: string) => (arms[k] ??= { e: 0, n: 0, shape: 0, words: 0, ms: [], missed: 0, takes: 0 })
const samples: string[] = []
function score(k: string, ref: string, text: string, names: string) {
  const a = align(ref, text)
  const s = arm(k)
  s.e += a.errors; s.n += a.refWords; s.shape += shapeErrors(text, names); s.words += a.refWords; s.takes++
}
const groups: (typeof clips)[] = []
for (let i = 0; i + 3 <= clips.length; i += 3) groups.push(clips.slice(i, i + 3))
let i0 = 0
const queue = groups.flatMap((g) => Array.from({ length: runs }, (_, r) => ({ g, r })))
async function worker() {
  for (;;) {
    const job = queue[i0++]
    if (!job) return
    const { g, r } = job
    const wavs = g.map((c) => new Uint8Array(readFileSync(join(dir, c.file))))
    const rawT: string[] = []
    for (let i = 0; i < wavs.length; i++) {
      const carry = i > 0 ? seamContext(rawT[i - 1]) : ''
      rawT.push(await stt(wavs[i], carry ? `${STT_BASE_PROMPT} ${carry}` : STT_BASE_PROMPT, i === wavs.length - 1 ? 'release' : 'background'))
    }
    // Short take: the first clip alone.
    {
      const ref = g[0].ref
      const before = await rules(rawT[0])
      const m = await fmtRelease(rawT[0])
      const ok = m.ms <= DEADLINE_MS && m.outcome !== 'failed' && m.outcome !== 'rejected'
      const after = ok ? m.text : before
      const names = m.text
      score('short: rules only (before)', ref, before, names)
      score('short: model within deadline (after)', ref, after, names)
      const s = arm('short: model within deadline (after)'); s.ms.push(m.ms); if (!ok) s.missed++
      if (r === 0 && samples.length < 6) samples.push(`- short ${g[0].id}\n  - before: ${before}\n  - after: ${after}`)
    }
    // Long take: pieces formatted by the model while speaking, the last clip is the tail.
    {
      const ref = g.map((c) => c.ref).join(' ')
      const fm = await Promise.all(rawT.slice(0, -1).map((t, i) => fmt(t, i > 0 ? seamContext(rawT[i - 1]) : undefined, false)))
      const stripped = fm.map((f, i) => (i > 0 ? stripEcho(f.text, seamContext(rawT[i - 1])) : f.text))
      const tail = rawT[rawT.length - 1]
      const prior = seamContext(rawT[rawT.length - 2])
      const tailRules = await rules(tail, prior)
      const m = await fmtRelease(tail, prior)
      const ok = m.ms <= DEADLINE_MS && m.outcome !== 'failed' && m.outcome !== 'rejected'
      const cont = rawT.map((t, i) => (i + 1 < rawT.length ? rawSeamContinues(t, rawT[i + 1]) : false))
      const join3 = (last: string) => joinPieces([...stripped, stripEcho(last, prior)], cont).text
      const before = join3(tailRules)
      const after = join3(ok ? m.text : tailRules)
      const names = [...fm.map((f) => f.text), m.text].join(' ')
      score('long: tail by rules (before)', ref, before, names)
      score('long: tail by model within deadline (after)', ref, after, names)
      const s = arm('long: tail by model within deadline (after)'); s.ms.push(m.ms); if (!ok) s.missed++
      if (r === 0 && samples.length < 12) samples.push(`- long ${g[0].id} tail\n  - before: ${tailRules}\n  - after: ${ok ? m.text : tailRules}`)
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker))
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]) : 0 }
let md = `## Release path (${groups.length} dictations x ${runs} runs, deadline ${DEADLINE_MS} ms, ${failures} speech retries)\n\n| arm | WER | sentence-shape errors / 100 words | format p50 ms | p90 | p99 | missed deadline |\n|---|---|---|---|---|---|---|\n`
for (const [k, s] of Object.entries(arms))
  md += `| ${k} | ${((100 * s.e) / s.n).toFixed(1)}% | ${((100 * s.shape) / s.words).toFixed(2)} | ${s.ms.length ? pct(s.ms, 0.5) : '-'} | ${s.ms.length ? pct(s.ms, 0.9) : '-'} | ${s.ms.length ? pct(s.ms, 0.99) : '-'} | ${s.ms.length ? `${s.missed}/${s.takes}` : '-'} |\n`
md += `\n### Samples (run 0)\n\n${samples.join('\n')}\n`
console.log(md)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md)
