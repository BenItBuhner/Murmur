/** Failure-case fixture eval; see below. */
import { evalEnv, plan } from './budget'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { handleFormat, handleTranscriptions, type GatewayHooks } from '../../../packages/backend/convex/lib/gatewayCore'
import { STT_BASE_PROMPT } from '../../../packages/text-engine/src/dictionary'
import { joinPieces, rawSeamContinues, seamContext, stripEcho } from '../../../packages/text-engine/src/seam'
import { wavPcm16 } from '../../../packages/text-engine/src/no-speech'
import { align } from './score'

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
const env = evalEnv()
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
 * Regression fixtures from real failures (fixtures/*.wav with a .ref.txt reference). Each take is
 * cut into 25 s pieces like the desktop's hands-free stream (carry prompt from the piece before,
 * the style hint on every piece) and must: never contain the prompt-like "Dictation with…" text,
 * cover the audio to its end (the reference's last words are present), and score WER against the
 * reference.  npx tsx eval/fixtures.ts _ [runs=3]
 */
// Real recordings are user data and are not committed: put <name>.wav + <name>.ref.txt in
// eval/fixtures-private (git-ignored) or point STT_FIXTURES_DIR at them.
const fx = process.env.STT_FIXTURES_DIR ?? resolve(import.meta.dirname, 'fixtures-private')
const fixtureFiles = existsSync(fx) ? readdirSync(fx).filter((n) => n.endsWith('.wav')) : []
if (!fixtureFiles.length) console.error(`no fixtures in ${fx} (not committed; set STT_FIXTURES_DIR)`)
const PIECE_SEC = 25
let md = `## Failure-case fixtures (${runs} runs)\n\n| fixture | run | WER | leaked "Dictation with" | ending kept | words |\n|---|---|---|---|---|---|\n`
let bad = 0
{
  // Pieces of each fixture per run, plus 8 release tails each; a release can be hedged (x2).
  const wavs = fixtureFiles
  const pieces = wavs.reduce((n, f) => n + Math.ceil(wavPcm16(new Uint8Array(readFileSync(join(fx, f))))!.samples.length / (PIECE_SEC * 16000)), 0)
  plan(runs * (pieces + wavs.length) + wavs.length * 8 * 2, `fixtures: ${wavs.length} fixtures x ${runs} runs + release tails`)
}
for (const f of fixtureFiles) {
  const ref = readFileSync(join(fx, f.replace(/\.wav$/, '.ref.txt')), 'utf8').replace(/\s+/g, ' ').trim()
  const pcm = wavPcm16(new Uint8Array(readFileSync(join(fx, f))))!.samples
  const step = PIECE_SEC * 16000
  const tailWords = ref.split(' ').slice(-12).join(' ')
  for (let r = 0; r < runs; r++) {
    const texts: string[] = []
    for (let at = 0; at < pcm.length; at += step) {
      const carry = texts.length ? seamContext(texts[texts.length - 1]) : ''
      const last = at + step >= pcm.length
      texts.push(await stt(wavOf([pcm.subarray(at, Math.min(pcm.length, at + step))]), carry ? `${STT_BASE_PROMPT} ${carry}` : STT_BASE_PROMPT, last ? 'release' : 'background'))
    }
    const out = joinPieces(texts).text
    const a = align(ref, out)
    const leaked = /dictation with/i.test(out)
    const tail = align(tailWords, out.split(/\s+/).slice(-30).join(' '), true)
    const endingKept = tail.errors <= 6
    if (leaked || !endingKept) bad++
    md += `| ${f} | ${r} | ${((100 * a.errors) / a.refWords).toFixed(1)}% | ${leaked ? 'YES' : 'no'} | ${endingKept ? 'yes' : 'NO'} | ${out.split(/\s+/).length} |\n`
    if (r === 0) md += `\n<details><summary>run 0 text</summary>\n\n${out}\n\n</details>\n\n`
  }
}
// The release tail the desktop sends after its last piece: several cut points, as each take's
// pauses differ. The carry is the end of the reference just before the cut.
md += `\n### Release tails\n\n| fixture | tail s | leaked | text end |\n|---|---|---|---|\n`
for (const f of fixtureFiles) {
  const ref = readFileSync(join(fx, f.replace(/\.wav$/, '.ref.txt')), 'utf8').replace(/\s+/g, ' ').trim()
  const pcm = wavPcm16(new Uint8Array(readFileSync(join(fx, f))))!.samples
  const total = pcm.length / 16000
  for (const sec of [12, 15, 18, 21, 24, 27, 30, 35]) {
    const words = ref.split(' ')
    const carry = seamContext(words.slice(0, Math.max(0, Math.round(words.length * (1 - sec / total)))).join(' '))
    const out = await stt(wavOf([pcm.subarray(pcm.length - sec * 16000)]), `${STT_BASE_PROMPT} ${carry}`, 'release')
    const leaked = /dictation with/i.test(out)
    if (leaked) bad++
    md += `| ${f} | ${sec} | ${leaked ? 'YES' : 'no'} | …${out.slice(-90)} |\n`
  }
}
md += `\n${bad ? `**${bad} check(s) failed**` : 'All checks passed.'}\n`
console.log(md)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md)
if (bad) process.exitCode = 1
