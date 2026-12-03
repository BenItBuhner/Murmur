/**
 * What the speech model answers for the failing piece of each fixture, under each prompt the
 * desktop might send: the raw verbose answer (segments with avg_logprob, compression_ratio,
 * no_speech_prob), straight from the upstream, so a guard can be built on what it really gives.
 *   npx tsx eval/probe.ts _ [runs=2]
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { STT_BASE_PROMPT } from '../../../packages/text-engine/src/dictionary'
import { wavPcm16 } from '../../../packages/text-engine/src/no-speech'

const runs = Number(process.argv[3] ?? 2)
const raw = readFileSync(resolve(import.meta.dirname, '../wrangler.jsonc'), 'utf8')
const vars = (JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')) as { vars: Record<string, string> }).vars
const base = String(vars.MURMUR_INFERENCE_STT_URL ?? '').replace(/\/+$/, '')
const key = process.env.MURMUR_INFERENCE_STT_KEY ?? ''
const models = Object.entries(vars).filter(([k]) => /STT.*MODEL/.test(k)).map(([k, v]) => `${k}=${v}`)

function wavOf(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length * 2)
  const v = new DataView(out.buffer)
  const tag = (o: number, t: string) => { for (let i = 0; i < 4; i++) out[o + i] = t.charCodeAt(i) }
  tag(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, pcm.length * 2, true)
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, pcm[i], true)
  return out
}
async function ask(model: string, wav: Uint8Array, prompt: string | null) {
  const f = new FormData()
  f.append('file', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'audio.wav')
  f.append('model', model); f.append('response_format', 'verbose_json'); f.append('temperature', '0')
  if (prompt) f.append('prompt', prompt)
  const t = performance.now()
  const res = await fetch(`${base}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: f })
  const body = await res.text()
  return { ms: Math.round(performance.now() - t), status: res.status, body }
}
// Real recordings are not committed: see eval/fixtures.ts (STT_FIXTURES_DIR, eval/fixtures-private).
const fx = process.env.STT_FIXTURES_DIR ?? resolve(import.meta.dirname, 'fixtures-private')
const cases = [
  { f: 'hallucination-2026-11-27.wav', from: 25.5, to: 48.9, carry: 'it would be nice to get a brief refresher on what we\'ve been trying to prioritize' },
  { f: 'instruction-leak-2026-11-27.wav', from: 206, to: 228, carry: 'Notably with performance as well, since that is also one of the primary factors' }
]
const modelIds = [...new Set(Object.entries(vars).filter(([k]) => /STT.*MODEL/.test(k)).map(([, v]) => v).filter(Boolean))]
let md = `## Probe (${base ? 'upstream set' : 'NO upstream'}; ${models.join(', ')})\n\n`
for (const c of cases.filter((k) => existsSync(join(fx, k.f)))) {
  const pcm = wavPcm16(new Uint8Array(readFileSync(join(fx, c.f))))!.samples
  const clip = wavOf(pcm.subarray(Math.round(c.from * 16000), Math.round(c.to * 16000)))
  for (const model of modelIds)
    for (const prompt of [null, STT_BASE_PROMPT, `${STT_BASE_PROMPT} ${c.carry}`])
      for (let r = 0; r < runs; r++) {
        const a = await ask(model, clip, prompt)
        let summary = a.body.slice(0, 300)
        try {
          const j = JSON.parse(a.body) as { text?: string; segments?: { start: number; end: number; avg_logprob?: number; compression_ratio?: number; no_speech_prob?: number; text: string }[] }
          summary = `${j.text}\n\n` + (j.segments ?? []).map((s) => `  - [${s.start?.toFixed(1)}-${s.end?.toFixed(1)}] lp=${s.avg_logprob?.toFixed(2)} cr=${s.compression_ratio?.toFixed(2)} ns=${s.no_speech_prob?.toFixed(2)} ${s.text}`).join('\n')
        } catch {}
        md += `### ${c.f} ${c.from}-${c.to}s · ${model} · prompt=${prompt ? JSON.stringify(prompt.slice(0, 50)) : 'none'} · run ${r} · ${a.status} ${a.ms} ms\n\n${summary}\n\n`
      }
}
console.log(md)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md)
