/**
 * Budget guard for every eval script. Import it first: it builds the env the scripts use and wraps
 * fetch, so no eval can spend the speech provider's daily allowance by accident.
 *
 * Dec 1 2026: four stt-eval runs sent ~37,000 audio requests through Groq-first aliases in four
 * hours. Groq's free tier drops to 100 requests a day per model on Dec 14, so:
 *
 * - Every speech model var that names a Groq-first alias (GROQ_FIRST) is pointed at SAFE_MODEL
 *   (murmur-bg-transcribe, Gemini/Riva first) unless STT_EVAL_ALLOW_GROQ=true. STT_EVAL_ENV_<VAR>
 *   overrides still apply after that, and any audio request that names a Groq-first alias without
 *   the allowance is refused before it leaves.
 * - STT_EVAL_MAX_UPSTREAM_REQUESTS (default 150) caps audio requests: a script refuses to start
 *   when its plan (clips x arms x runs, hedges counted) is over it, and stops at the cap mid-run.
 * - At most STT_EVAL_CONCURRENCY (default 1, never more than 2) audio requests run at once, with
 *   STT_EVAL_SPACING_MS (default 400) between starts.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const GROQ_FIRST = new Set(
  (process.env.STT_EVAL_GROQ_ALIASES ?? 'murmur-fast-transcribe,transcribe-1').split(',').map((s) => s.trim()).filter(Boolean)
)
export const SAFE_MODEL = process.env.STT_EVAL_SAFE_MODEL?.trim() || 'murmur-bg-transcribe'
export const allowGroq = /^(1|true|yes)$/i.test(process.env.STT_EVAL_ALLOW_GROQ ?? '')
export const maxRequests = (() => {
  const n = Number(process.env.STT_EVAL_MAX_UPSTREAM_REQUESTS ?? 150)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 150
})()
export const concurrency = Math.max(1, Math.min(2, Number(process.env.STT_EVAL_CONCURRENCY ?? 1) || 1))
const spacingMs = Math.max(0, Number(process.env.STT_EVAL_SPACING_MS ?? 400) || 0)

/** Worker vars from wrangler.jsonc, made Groq-safe, then STT_EVAL_ENV_ overrides and the keys. */
export function evalEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const raw = readFileSync(resolve(import.meta.dirname, '../wrangler.jsonc'), 'utf8')
  const vars = (JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')) as { vars: Record<string, string> }).vars
  const env: Record<string, string> = { ...vars }
  if (!allowGroq) for (const [k, v] of Object.entries(env)) if (/^MURMUR_INFERENCE_STT_\w*MODEL$/.test(k) && GROQ_FIRST.has(v)) env[k] = SAFE_MODEL
  for (const [k, v] of Object.entries(source)) if (k.startsWith('STT_EVAL_ENV_') && v) env[k.slice(13)] = v
  env.MURMUR_INFERENCE_STT_KEY = source.MURMUR_INFERENCE_STT_KEY ?? ''
  env.MURMUR_INFERENCE_LLM_KEY = source.MURMUR_INFERENCE_LLM_KEY ?? ''
  return env
}

export class BudgetError extends Error {}

/** Refuses to start a script whose planned audio requests are over the cap. */
export function plan(requests: number, what: string): void {
  const line = `[budget] ${what}: ${requests} planned audio requests (cap ${maxRequests}, Groq-first aliases ${allowGroq ? 'ALLOWED' : 'blocked'}, concurrency ${concurrency})`
  console.error(line)
  if (requests > maxRequests) {
    console.error(`[budget] refusing to start: ${requests} > STT_EVAL_MAX_UPSTREAM_REQUESTS=${maxRequests}. Narrow arms/runs or raise the cap on purpose.`)
    process.exit(2)
  }
}

let sent = 0
let refused = 0
let active = 0
let lastStart = 0
const waiters: Array<() => void> = []
export const used = (): { sent: number; refused: number } => ({ sent, refused })

const isAudio = (url: string): boolean => /\/audio\/(transcriptions|translations)\b/.test(url)

async function modelOf(body: unknown): Promise<string | null> {
  if (body instanceof FormData) return String(body.get('model') ?? '') || null
  return null
}

async function slot(): Promise<void> {
  while (active >= concurrency) await new Promise<void>((r) => waiters.push(r))
  active++
  const wait = lastStart + spacingMs - Date.now()
  lastStart = Math.max(Date.now(), lastStart + spacingMs)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
}
function release(): void {
  active--
  waiters.shift()?.()
}

/** Wraps fetch: audio requests are checked for Groq-first models, counted, capped and paced. */
export function guardFetch(): void {
  const inner = globalThis.fetch
  if ((inner as { __sttBudget?: boolean }).__sttBudget) return
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input)
    if (!isAudio(url)) return inner(input, init)
    const model = await modelOf(init?.body ?? null)
    if (model && GROQ_FIRST.has(model) && !allowGroq) {
      refused++
      throw new BudgetError(`[budget] refused: "${model}" is Groq-first; set allow_groq (STT_EVAL_ALLOW_GROQ=true) to use it`)
    }
    if (sent >= maxRequests) {
      console.error(`[budget] cap of ${maxRequests} audio requests reached; stopping`)
      process.exit(3)
    }
    sent++
    await slot()
    try {
      return await inner(input, init)
    } finally {
      release()
    }
  }
  Object.assign(wrapped, { __sttBudget: true })
  globalThis.fetch = wrapped as typeof fetch
}

guardFetch()
