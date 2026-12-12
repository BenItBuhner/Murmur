import { CORRECT_MAX_CHARS, cleanCorrection, correctionMessages, guardCorrection, parseOverride } from './quickCorrect'
import { messageAsEventStream, toAnthropicMessage, toChatRequest } from './agentTranslate'
import { formatTranscript } from '../../../text-engine/src/format'
import { finish } from '../../../text-engine/src/cleanup'
import { dropSilentSegments } from '../../../text-engine/src/hallucination'
import { cutPromptLeak, promptLeakAt, stripPromptEcho } from '../../../text-engine/src/prompt-echo'
import { dropNoSpeechAnswer } from '../../../text-engine/src/no-speech'
import { sttLanguageField } from '../../../text-engine/src/languages'
import { joinPieces, joinSeam, stripEcho } from '../../../text-engine/src/seam'
import { layoutText, wantsLayout, type LayoutResult } from '../../../text-engine/src/layout'
import { countWords } from '../../../text-engine/src/text'
import type { AppCategory, ChatMessage, ChatOptions, ChatResult, FormatContext, Layout } from '../../../text-engine/src/types'
import {
  MAX_COMPLETION_TOKENS,
  MURMUR_MODELS,
  SPEED_FALLBACK_HEADER,
  SPEED_FIELD,
  SPEED_HEADER,
  SPEED_MODES,
  STT_PASSTHROUGH_FIELDS,
  chooseSttModel,
  clipSeconds,
  measuredSeconds,
  describeUpstreamOutcome,
  gatewayError,
  limitDetail,
  limitError,
  modelsPayload,
  multipartBoundary,
  parseFormatRequest,
  parseMultipart,
  parseSpeedMode,
  privateTestingError,
  providerDownFailure,
  readUpstreams,
  tokensUsed,
  transcriptWords,
  unavailableMessage,
  upstreamFailureResponse,
  upstreamModelFor,
  upstreamRejectedModel,
  type Env,
  type GatewayIdentity,
  type InferenceKind,
  type MultipartFile,
  type SpeedFallback,
  type SpeedMode,
  type Upstream,
  type UpstreamFailure,
  chooseLlmModel,
  LLM_SPEED_HEADER,
  parseTier,
  TIER_HEADER,
  type Tier,
  parseFinishRequest,
  type FinishRequest
} from './inference'
import type { Meter, Refusal } from './entitlements'
import type { AccessState, Plan } from './plans'
import { admitFormat, dedupeFormat, releaseFormat } from './formatGuard'
import {
  FAILOVER_ONLY_MS,
  MIN_CALL_MS,
  callUpstream,
  failoverWorthwhile,
  hedgeAfterMs,
  modelDown,
  noteModelOutcome,
  llmHedgeAfterMs,
  hedged,
  readUpstreamBudgets,
  releaseFormatDeadlineMs,
  sttBudgetMs,
  type UnavailableReason,
  type UpstreamOutcome
} from './upstream'

/**
 * Managed inference: an OpenAI-compatible facade in front of the model providers the operator
 * configured for this instance. Clients authenticate with their Clerk session JWT (as the bearer
 * token, exactly where an API key would go), the account's tier decides the allowance, and the
 * provider credentials never leave the deployment's environment variables. During private testing
 * (lib/access.ts) only the accounts on the list get past `authorize`.
 *
 * Every provider call runs under a budget with one safe retry (lib/upstream.ts); a provider that
 * is down answers `provider_unavailable` within it, and after a few such answers in a row the
 * breaker answers for it until the cooldown has passed.
 *
 * Shared by convex/gateway.ts (Convex HTTP actions, kept behind MURMUR_CONVEX_GATEWAY) and the
 * inference Worker in apps/inference-worker.
 */

const JSON_HEADERS = { 'content-type': 'application/json' }

/**
 * What one request did upstream, for the client's per-dictation diagnostics and the gateway's
 * own log: which of the instance's models answered (by role, never the provider's model name),
 * how long it took, and whether a hedge or a failover was needed. Sent as the `x-murmur-trace`
 * header (JSON) on transcriptions and in the body of `/v1/format` and `/v1/dictate/release`.
 */
export const TRACE_HEADER = 'x-murmur-trace'

export type ModelRole = 'fast' | 'normal' | 'pro' | 'background' | 'hedge' | 'fallback'

export interface CallTrace {
  /** The model that gave the answer (or the primary's, when nothing usable came back). */
  role: ModelRole
  ms: number
  ok: boolean
  /** A second model was asked because the first was slow (hedge) or failed fast (failover). */
  hedged?: boolean
  failover?: boolean
  /** Provider round trips this call made (a quick retry after a dropped connection makes 2). */
  attempts?: number
  /** HTTP status of a failed answer, or the reason no answer came. */
  error?: string
}

export function roleOf(upstream: Upstream, model: string): ModelRole {
  if (model === upstream.fastModel) return 'fast'
  if (model === upstream.hedgeModel) return 'hedge'
  if (model === upstream.fallbackModel) return 'fallback'
  if (model === upstream.bgModel) return 'background'
  if (upstream.proModel && model === upstream.proModel) return 'pro'
  return 'normal'
}

function outcomeError(o: { kind: string; res?: Response }): string | undefined {
  if (o.kind === 'timeout') return 'timeout'
  if (o.kind === 'unreachable') return 'unreachable'
  return o.res && !o.res.ok ? String(o.res.status) : undefined
}

/** The provider's recent health as the gate saw it (the breaker in lib/upstream.ts). */
export interface ProviderState {
  failures: number
  openForSec: number | null
}

/** What `authorize` answers; mirrors `inference.authorize`'s validator with ids as strings. */
export type Gate =
  | {
      ok: true
      /** Whatever the `record` hook needs to find the account again (a Convex id, a Clerk id). */
      userId: string
      plan: Plan
      planState: AccessState
      paused: Meter | null
      provider: ProviderState
    }
  | { ok: false; plan: Plan; planState: AccessState; refusal: Refusal; denied?: undefined; unavailable?: undefined }
  | { ok: false; plan: 'testing'; planState: 'testing'; denied: 'private_testing'; unavailable?: undefined }
  | { ok: false; plan: Plan; planState: AccessState; unavailable: { retryAfterSec: number }; denied?: undefined }
type Allowed = Extract<Gate, { ok: true }>

/**
 * Where the gateway keeps its state. The Convex HTTP actions (convex/gateway.ts) back these with
 * internal functions; the inference Worker (apps/inference-worker) backs them with a cached
 * entitlement lookup, an in-memory breaker and batched usage reports, so a dictation through the
 * Worker costs Convex nothing per request.
 */
export interface GatewayHooks {
  env: Env
  access(identity: GatewayIdentity): Promise<AccessState>
  authorize(args: {
    identity: GatewayIdentity
    kind: InferenceKind
    seconds?: number
    degradable?: boolean
  }): Promise<Gate>
  record(args: {
    userId: string
    identity: GatewayIdentity
    kind: InferenceKind
    seconds?: number
    tokens?: number
    words?: number
  }): Promise<void>
  providerFailed(kind: InferenceKind, reason: UnavailableReason): Promise<ProviderState>
  providerRecovered(kind: InferenceKind): Promise<void>
}

/** The answer for a request `authorize` turned down. */
function gateRefusal(hooks: GatewayHooks, gate: Exclude<Gate, { ok: true }>, kind: InferenceKind): Response {
  if (gate.denied !== undefined) return privateTestingError()
  if (gate.unavailable !== undefined) {
    console.warn(`[gateway] ${kind} provider breaker open; refused without asking the provider`)
    return upstreamFailureResponse(providerDownFailure(kind, gate.unavailable.retryAfterSec))
  }
  return limitError(gate.refusal, gate.plan, gate.planState, hooks.env)
}

/**
 * A provider call that did not come back usable: a `provider_unavailable` counts against the
 * provider's breaker and carries the cooldown it may have opened as its `Retry-After`; every
 * other failure is reported as it is. Nothing is billed for any of them.
 */
async function providerFailure(
  hooks: GatewayHooks,
  kind: InferenceKind,
  failure: UpstreamFailure,
  upstreamMs: number
): Promise<Response> {
  if (!failure.unavailable) {
    console.warn(`[gateway] ${kind} upstream -> ${failure.status} ${failure.code} upstreamMs=${upstreamMs}`)
    return upstreamFailureResponse(failure)
  }
  const state = await hooks.providerFailed(kind, failure.unavailable.reason)
  console.warn(
    `[gateway] ${kind} provider unavailable (${failure.unavailable.reason}${failure.detail ? `: ${failure.detail.slice(0, 120)}` : ''}) upstreamMs=${upstreamMs} failures=${state.failures}${state.openForSec !== null ? ` breakerOpenSec=${state.openForSec}` : ''}`
  )
  return upstreamFailureResponse(failure, state.openForSec ?? undefined)
}

/** The provider answered: forget the failures counted against it, if there were any. */
async function providerAnswered(hooks: GatewayHooks, kind: InferenceKind, gate: Allowed): Promise<void> {
  if (gate.provider.failures > 0) await hooks.providerRecovered(kind)
}

function modelNotFound(requested: string, available: string): Response {
  return gatewayError(
    404,
    'model_not_found',
    `Unknown model "${requested}". Available models: ${available}`
  )
}

export async function handleModels(hooks: GatewayHooks, identity: GatewayIdentity | null): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Murmur models')
  if ((await hooks.access(identity)) === 'testing')
    return privateTestingError()
  return new Response(JSON.stringify(modelsPayload(readUpstreams(hooks.env))), {
    status: 200,
    headers: JSON_HEADERS
  })
}

/**
 * The answer without the prompt read back (see text-engine/src/prompt-echo.ts), segments included;
 * null when there is none.
 */
export function dropPromptEcho(
  answer: { text?: unknown; segments?: unknown },
  prompt: string | undefined
): { text: string; segments?: unknown[] } | null {
  const text = typeof answer.text === 'string' ? answer.text : ''
  const stripped = stripPromptEcho(text, prompt)
  if (stripped === text) return null
  if (!Array.isArray(answer.segments)) return { text: stripped }
  const segments = (answer.segments as { text?: unknown }[])
    .map((seg) => {
      const t = typeof seg.text === 'string' ? seg.text : ''
      const kept = stripPromptEcho(t, prompt)
      if (kept === t) return seg
      return kept ? { ...seg, text: (/^\s/.test(t) ? ' ' : '') + kept } : null
    })
    .filter((seg) => seg !== null)
  return { text: stripped, segments }
}

export async function handleTranscriptions(
  hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Murmur models')
  const upstream = readUpstreams(hooks.env).stt
  if (!upstream)
    return gatewayError(503, 'not_configured', 'This Murmur instance does not offer a managed speech model')

  const contentType = request.headers.get('content-type')
  const body = new Uint8Array(await request.arrayBuffer())
  let fields: Record<string, string[]> = {}
  let file: MultipartFile | undefined
  if (multipartBoundary(contentType)) {
    let parsed
    try {
      parsed = parseMultipart(body, contentType)
    } catch (err) {
      return gatewayError(400, 'bad_request', err instanceof Error ? err.message : 'Malformed multipart body')
    }
    fields = parsed.fields
    file = parsed.files.find((f) => f.name === 'file') ?? parsed.files[0]
  } else if (contentType && /^audio\//i.test(contentType) && body.length) {
    // curl-friendly form: the raw clip as the body, the parameters in the query string.
    const params = new URL(request.url).searchParams
    for (const [key, value] of params) (fields[key] ??= []).push(value)
    file = { name: 'file', filename: 'audio.wav', type: contentType, data: body }
  } else {
    return gatewayError(400, 'bad_request', 'Send multipart/form-data with a "file" part, or raw audio/* with parameters in the query string')
  }
  if (!file || !file.data.length) return gatewayError(400, 'bad_request', 'No audio file in the request')
  const requested = fields.model?.[0] ?? ''
  if (requested !== MURMUR_MODELS.stt) return modelNotFound(requested, MURMUR_MODELS.stt)
  // Absent (every client from before speed modes) means normal; a value that is neither mode is a
  // client bug worth hearing about rather than a silent normal.
  const speed = parseSpeedMode(fields[SPEED_FIELD]?.[0])
  if (!speed)
    return gatewayError(400, 'bad_request', `"${SPEED_FIELD}" must be one of: ${SPEED_MODES.join(', ')}`)

  const seconds = clipSeconds(file.data)
  const gate = await hooks.authorize({ identity,
    kind: 'stt',
    seconds
  })
  if (!gate.ok) return gateRefusal(hooks, gate, 'stt')

  // A stock phrase said to silence ("Thank you.") is dropped by segment, so the model is asked for
  // its verbose answer whenever the client wants JSON; the client still gets the shape it asked for.
  const asked = (fields.response_format?.[0] ?? 'json').trim().toLowerCase()
  let upstreamFormat = asked === 'json' ? 'verbose_json' : asked
  // Models that cannot give segments or timings (the background/hedge pool: NVIDIA Riva) are asked
  // for plain JSON; asking them for verbose_json made the proxy skip them for its Groq fallback.
  const plainOnly = (m: string): boolean => m === upstream.bgModel || m === upstream.hedgeModel
  const buildForm = (upstreamModel: string, withoutPrompt = false): FormData => {
    const form = new FormData()
    form.append(
      'file',
      new Blob([file.data as BlobPart], { type: file.type || 'audio/wav' }),
      file.filename || 'audio.wav'
    )
    form.append('model', upstreamModel)
    for (const [key, values] of Object.entries(fields)) {
      if (!STT_PASSTHROUGH_FIELDS.has(key) || key === 'response_format') continue
      if (plainOnly(upstreamModel) && key.startsWith('timestamp_granularities')) continue
      if (withoutPrompt && key === 'prompt') continue
      // Clients speak to the Murmur alias and send the singular `language`; an OpenAI gpt-transcribe
      // upstream takes `languages[]` instead.
      const upstreamKey = key === 'language' ? sttLanguageField(upstreamModel) : key
      for (const value of values) form.append(upstreamKey, value)
    }
    form.append('response_format', plainOnly(upstreamModel) && upstreamFormat === 'verbose_json' ? 'json' : upstreamFormat)
    return form
  }
  const headers: Record<string, string> = {}
  if (upstream.apiKey) headers.authorization = `Bearer ${upstream.apiKey}`
  // One budget for the request, clip length included: a second model call (below) gets what is left.
  const budgetMs = sttBudgetMs(readUpstreamBudgets(hooks.env).stt, seconds)
  const started = Date.now()
  const transcribe = (upstreamModel: string, withoutPrompt = false) =>
    callUpstream(
      `${upstream.baseUrl}/audio/transcriptions`,
      () => ({ method: 'POST', headers, body: buildForm(upstreamModel, withoutPrompt) }),
      Math.max(1_000, budgetMs - (Date.now() - started))
    )

  // The tier's model for normal; the fast model for fast, or the tier's model again when the
  // instance has none, and again when the provider does not know the fast model yet. Either way
  // the answer says which mode ran, so a client can tell the user that Fast is not there yet.
  const tier = parseTier(request.headers.get(TIER_HEADER))
  const choice = chooseSttModel(upstream, gate.plan, speed, tier)
  let ran: SpeedMode = choice.speed
  let fallback: SpeedFallback | undefined = choice.fallback
  let usedModel = choice.model
  // What the user is waiting for is hedged: a release that has not answered in time is asked of
  // the other speech model too, and the first usable answer wins.
  const normalStt = upstreamModelFor(upstream, gate.plan)
  // Longer clips legitimately take longer: the hedge waits 50 ms more per second of audio.
  const hedgeBase = hedgeAfterMs(hooks.env)
  const sttHedgeMs = hedgeBase === null ? null : hedgeBase + Math.round(seconds * 20)
  // The hedge goes to another provider pool when one is configured (_HEDGE_MODEL).
  // A background piece is never raced, but one its pool failed is asked of the release's normal
  // model at once (failover), so a piece is not lost to a pool in its rate-limit cooldown.
  const altStt =
    tier === 'release'
      ? (upstream.hedgeModel ?? (choice.model === normalStt ? upstream.fastModel : normalStt))
      : normalStt
  let altResult: UpstreamOutcome | undefined
  let primaryResult: UpstreamOutcome | undefined
  // A release model that just failed is skipped: its hedge goes first, with no wait on the dead one.
  const skipPrimary = tier === 'release' && !!altStt && altStt !== choice.model && modelDown(choice.model)
  if (skipPrimary) console.warn(`[gateway] stt release model "${choice.model}" failed recently; asking ${altStt} first`)
  const askPrimary = async () => (primaryResult = await transcribe(choice.model))
  const askAlt = altStt && altStt !== choice.model ? async () => (altResult = await transcribe(altStt)) : null
  // Skipped, the down model is still the failover when the hedge pool fails too.
  const first = await hedged(
    skipPrimary ? askAlt! : askPrimary,
    skipPrimary ? askPrimary : askAlt,
    skipPrimary ? FAILOVER_ONLY_MS : tier === 'release' ? sttHedgeMs : FAILOVER_ONLY_MS,
    (a) => a.kind === 'response' && a.res.ok,
    (a) =>
      a.kind !== 'response' ||
      failoverWorthwhile(a.res.status) ||
      upstreamRejectedModel(a.res.status, a.text, choice.model)
  )
  if (tier === 'release') {
    noteModelOutcome(choice.model, primaryResult)
    if (altStt) noteModelOutcome(altStt, altResult)
  }
  if (skipPrimary) first.winner = first.winner === 'primary' ? 'alternate' : 'primary'
  let attempt = first.value
  // The fast model is one the provider does not serve: that is the same story whether the
  // failover or the repeat below reached the normal model, and the answer says so.
  const rejected = primaryResult
  const primaryRejected =
    first.failover === true &&
    choice.normalModel !== undefined &&
    rejected?.kind === 'response' &&
    !rejected.res.ok &&
    upstreamRejectedModel(rejected.res.status, rejected.text, choice.model)
  if (first.winner === 'alternate') {
    usedModel = altStt!
    ran = altStt === upstream.fastModel ? 'fast' : 'normal'
  } else if (primaryRejected && altStt === choice.normalModel && altResult) {
    // Both failed and the failover already was the normal model: its answer is the one to report.
    attempt = altResult
    usedModel = altStt!
  }
  if (primaryRejected && rejected?.kind === 'response') {
    console.warn(
      `[gateway] stt fast model "${choice.model}" rejected by the provider (HTTP ${rejected.res.status}); using the normal model`
    )
    if (altStt === choice.normalModel) {
      ran = 'normal'
      fallback = 'model_not_found'
    }
  }
  if (first.failover) console.warn(`[gateway] stt ${tier} primary failed (${outcomeError(first.value) ?? 'unusable'}) before the hedge; failed over, ${first.winner} won`)
  else if (first.hedged) console.log(`[gateway] stt hedged after ${sttHedgeMs} ms; ${first.winner} won`)
  if (tier === 'background') console.log(`[gateway] stt tier=background model=${usedModel}`)
  if (attempt.kind !== 'response')
    return providerFailure(hooks, 'stt', describeUpstreamOutcome('stt', attempt), Date.now() - started)
  if (
    !attempt.res.ok &&
    choice.normalModel !== undefined &&
    usedModel === choice.model &&
    !(primaryRejected && altStt === choice.normalModel) &&
    upstreamRejectedModel(attempt.res.status, attempt.text, choice.model)
  ) {
    console.warn(
      `[gateway] stt fast model "${choice.model}" rejected by the provider (HTTP ${attempt.res.status}); using the normal model`
    )
    ran = 'normal'
    fallback = 'model_not_found'
    usedModel = choice.normalModel
    attempt = await transcribe(choice.normalModel)
    if (attempt.kind !== 'response')
      return providerFailure(hooks, 'stt', describeUpstreamOutcome('stt', attempt), Date.now() - started)
  }
  // An upstream without verbose answers: ask again for exactly what the client asked for.
  if (
    !attempt.res.ok &&
    upstreamFormat !== asked &&
    attempt.res.status === 400 &&
    /response_format|verbose/i.test(attempt.text)
  ) {
    upstreamFormat = asked
    attempt = await transcribe(usedModel)
    if (attempt.kind !== 'response')
      return providerFailure(hooks, 'stt', describeUpstreamOutcome('stt', attempt), Date.now() - started)
  }
  const { res } = attempt
  let text = attempt.text
  if (!res.ok) return providerFailure(hooks, 'stt', describeUpstreamOutcome('stt', attempt), Date.now() - started)
  let json: { duration?: number; text?: unknown; segments?: unknown } | undefined
  try {
    json = JSON.parse(text) as { duration?: number; text?: unknown; segments?: unknown }
  } catch {
    json = undefined
  }
  const measured = measuredSeconds(file.data)
  let silenced = 0
  let echoed = false
  let leaked: 'cut' | 'redecoded' | null = null
  let noSpeechReason: string | null = null
  if (json && (upstreamFormat === 'verbose_json' || upstreamFormat === 'json')) {
    const clipSec = measured ?? (typeof json.duration === 'number' ? json.duration : seconds)
    let dropped = dropSilentSegments(json, clipSec)
    if (dropped) {
      silenced = (Array.isArray(json.segments) ? json.segments.length : 1) - (dropped.segments?.length ?? 0)
      json = { ...json, text: dropped.text, ...(dropped.segments ? { segments: dropped.segments } : {}) }
    }
    // A clip without speech can come back as the prompt itself ("Dictation with punctuation.").
    const echo = dropPromptEcho(json, fields.prompt?.[0])
    if (echo) {
      echoed = true
      json = { ...json, ...echo }
      dropped ??= { text: echo.text, segments: undefined }
    }
    // Words said over non-speech: "Thank you." to silence, "Gracias." to hiss, "Music playing.",
    // the prompt read back or a loop over room noise (see text-engine/src/no-speech.ts).
    const noSpeech = dropNoSpeechAnswer(json, file.data, clipSec, fields.prompt?.[0])
    if (noSpeech) {
      noSpeechReason = noSpeech.reason
      json = { ...json, text: noSpeech.text, ...(noSpeech.segments ? { segments: noSpeech.segments } : {}) }
      dropped ??= { text: noSpeech.text, segments: undefined }
    }
    // The style hint leaking into speech the model could not follow ("Dictation with a modern
    // history of the image…", Nov 27 2026): the clip is decoded again on the normal model without
    // a prompt, and that answer is used when it has no leak; otherwise the leak is cut off.
    const prompt = fields.prompt?.[0]
    if (promptLeakAt(typeof json.text === 'string' ? json.text : '', prompt) >= 0) {
      leaked = 'cut'
      const again = await transcribe(normalStt ?? usedModel, true)
      let redone: typeof json | undefined
      if (again.kind === 'response' && again.res.ok) {
        try {
          redone = JSON.parse(again.text) as typeof json
        } catch {
          redone = undefined
        }
      }
      const redoneText = typeof redone?.text === 'string' ? redone.text : ''
      if (redone && redoneText.trim() && promptLeakAt(redoneText, prompt) < 0) {
        leaked = 'redecoded'
        json = redone
        const again2 = dropSilentSegments(json, clipSec)
        if (again2) json = { ...json, text: again2.text, ...(again2.segments ? { segments: again2.segments } : {}) }
      } else {
        const cutText = cutPromptLeak(String(json.text ?? ''), prompt)
        const segs = Array.isArray(json.segments) ? (json.segments as { text?: unknown }[]) : null
        const first = segs ? segs.findIndex((seg) => promptLeakAt(String(seg.text ?? '').trim(), prompt) >= 0) : -1
        json = { ...json, text: cutText, ...(segs && first >= 0 ? { segments: segs.slice(0, first) } : {}) }
      }
      dropped ??= { text: String(json.text ?? ''), segments: undefined }
      console.warn(`[gateway] stt prompt leak ${leaked} (clip ${clipSec.toFixed(1)} s)`)
    }
    // The client asked for JSON: the plain answer, as before.
    const verbose = Array.isArray(json.segments)
    if (asked === 'json' && verbose) {
      const { segments: _segments, ...rest } = json
      void _segments
      // The plain answer, as before: the text (and whatever the upstream adds) without segments.
      text = JSON.stringify({
        text: typeof rest.text === 'string' ? rest.text : '',
        ...(typeof rest.duration === 'number' ? { duration: rest.duration } : {})
      })
    } else if (dropped) text = JSON.stringify(json)
  }
  const billed = measured ?? (typeof json?.duration === 'number' ? json.duration : seconds)
  const upstreamType = res.headers.get('content-type') ?? 'application/json'
  const words = transcriptWords(text, upstreamType)
  await hooks.record({ userId: gate.userId, identity, kind: 'stt', seconds: billed, words })
  await providerAnswered(hooks, 'stt', gate)
  const speedNote = fallback ? `${ran} (asked ${speed}, ${fallback})` : ran
  const trace: CallTrace = {
    role: roleOf(upstream, usedModel),
    ms: Date.now() - started,
    ok: true,
    ...(first.hedged ? { hedged: true } : {}),
    ...(first.failover ? { failover: true } : {}),
    ...(attempt.attempts > 1 ? { attempts: attempt.attempts } : {})
  }
  console.log(
    `[gateway] stt plan=${gate.plan} tier=${tier} speed=${speedNote} model=${trace.role} seconds=${billed.toFixed(1)} words=${words}${silenced ? ` silenced=${silenced}` : ''}${echoed ? ' prompt_echo=dropped' : ''}${leaked ? ` prompt_leak=${leaked}` : ''}${noSpeechReason ? ` no_speech=${noSpeechReason}` : ''} upstreamMs=${trace.ms}${attempt.attempts > 1 ? ` attempts=${attempt.attempts}` : ''}${first.hedged ? ` hedged=${first.failover ? 'failover' : 'slow'}` : ''}`
  )
  const responseHeaders: Record<string, string> = {
    'content-type': upstreamType,
    [SPEED_HEADER]: ran,
    [TRACE_HEADER]: JSON.stringify(trace)
  }
  if (fallback) responseHeaders[SPEED_FALLBACK_HEADER] = fallback
  return new Response(text, { status: 200, headers: responseHeaders })
}

/** Chat parameters a client may set; anything else (tools, n, streaming) is dropped. */
const CHAT_PASSTHROUGH = [
  'messages',
  'temperature',
  'top_p',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'response_format'
] as const

export async function handleChatCompletions(
  hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Murmur models')
  const upstream = readUpstreams(hooks.env).llm
  if (!upstream)
    return gatewayError(503, 'not_configured', 'This Murmur instance does not offer a managed formatting model')

  let input: Record<string, unknown>
  try {
    input = (await request.json()) as Record<string, unknown>
  } catch {
    return gatewayError(400, 'bad_request', 'Body must be JSON')
  }
  if (!input || typeof input !== 'object') return gatewayError(400, 'bad_request', 'Body must be a JSON object')
  const requested = typeof input.model === 'string' ? input.model : ''
  if (requested !== MURMUR_MODELS.llm) return modelNotFound(requested, MURMUR_MODELS.llm)
  if (!Array.isArray(input.messages) || input.messages.length === 0)
    return gatewayError(400, 'bad_request', '"messages" must be a non-empty array')

  const gate = await hooks.authorize({ identity, kind: 'llm' })
  if (!gate.ok) return gateRefusal(hooks, gate, 'llm')

  // The same per-user caps as /v1/format; a raw completion has no rule-based answer, so over the
  // cap the client is told to wait.
  const admitted = admitFormat(gate.userId)
  if (!admitted.ok) {
    console.warn(`[gateway] llm over the per-user ${admitted.reason} cap; refused`)
    return gatewayError(429, 'rate_limited', 'Too many formatting requests at once; try again in a moment', {
      'retry-after': '5'
    })
  }
  try {
    return await chatCompletionOnce(hooks, upstream, gate, identity, input, parseTier(request.headers.get(TIER_HEADER)))
  } finally {
    releaseFormat(gate.userId)
  }
}

async function chatCompletionOnce(
  hooks: GatewayHooks,
  upstream: Upstream,
  gate: Allowed,
  identity: GatewayIdentity,
  input: Record<string, unknown>,
  chatTier: Tier
): Promise<Response> {
  const outbound: Record<string, unknown> = {
    model: chooseLlmModel(upstream, gate.plan, chatTier, 'normal').model,
    stream: false
  }
  for (const key of CHAT_PASSTHROUGH) if (input[key] !== undefined) outbound[key] = input[key]
  const requestedMax = typeof input.max_tokens === 'number' ? input.max_tokens : 1024
  outbound.max_tokens = Math.max(1, Math.min(MAX_COMPLETION_TOKENS, Math.floor(requestedMax)))
  const requestBody = JSON.stringify(outbound)

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (upstream.apiKey) headers.authorization = `Bearer ${upstream.apiKey}`
  const started = Date.now()
  const outcome = await callUpstream(
    `${upstream.baseUrl}/chat/completions`,
    () => ({ method: 'POST', headers, body: requestBody }),
    readUpstreamBudgets(hooks.env).chatMs
  )
  if (outcome.kind !== 'response' || !outcome.res.ok)
    return providerFailure(hooks, 'llm', describeUpstreamOutcome('llm', outcome), Date.now() - started)
  const { text } = outcome
  let json: Record<string, unknown>
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    return gatewayError(502, 'upstream_error', 'The model provider returned a malformed answer')
  }
  const tokens = tokensUsed(
    json.usage as { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number } | undefined,
    requestBody.length,
    text.length
  )
  await hooks.record({ userId: gate.userId, identity, kind: 'llm', tokens })
  await providerAnswered(hooks, 'llm', gate)
  console.log(`[gateway] llm plan=${gate.plan} tokens=${tokens} upstreamMs=${Date.now() - started}`)
  // The upstream model is the instance's business; clients asked for the Murmur alias.
  return new Response(JSON.stringify({ ...json, model: MURMUR_MODELS.llm }), { status: 200, headers: JSON_HEADERS })
}

/**
 * Murmur's formatting endpoint: the transcript and the dictation's context in, the text to insert
 * out. The text engine (packages/text-engine) builds the prompt, verifies the answer, retries once
 * in strict mode and falls back to its rule-based cleanup; every model round trip is billed.
 *
 *   POST /v1/format
 *   { transcript, context: { category, tone, app?, language?, precedingText?, instructions?,
 *                           dictionary?: [{ word, aliases }], keepVerbatim?: [] } }
 *   -> { text, pressEnter, status, modelText?, llmMs, stages, model }
 *
 * A provider that is down never fails a dictation here: the engine's rule-based text goes out
 * with `status.outcome = "failed"` and the `provider_unavailable` sentence as its detail, and when
 * the provider's breaker is open the model is not asked at all.
 */
export async function handleFormat(
  hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Murmur models')
  const upstream = readUpstreams(hooks.env).llm
  if (!upstream)
    return gatewayError(503, 'not_configured', 'This Murmur instance does not offer a managed formatting model')

  let input: unknown
  try {
    input = await request.json()
  } catch {
    return gatewayError(400, 'bad_request', 'Body must be JSON')
  }
  const parsed = parseFormatRequest(input)
  if (!parsed.ok) return gatewayError(400, 'bad_request', parsed.message)

  const gate = await hooks.authorize({ identity,
    kind: 'llm',
    degradable: true
  })
  if (!gate.ok) return gateRefusal(hooks, gate, 'llm')

  const finishReq = parseFinishRequest((input as Record<string, unknown>).finish)
  // Identical requests from one user already in flight share one answer, so a client that
  // re-sends cannot multiply the provider calls.
  const tier = parseTier(request.headers.get(TIER_HEADER))
  const speed: SpeedMode = (request.headers.get(LLM_SPEED_HEADER) ?? '').trim().toLowerCase() === 'fast' ? 'fast' : 'normal'
  const key = `${gate.userId}\u0000${tier}\u0000${speed}\u0000${JSON.stringify(parsed.request)}`
  const { value: body, shared } = await dedupeFormat(key, () =>
    formatOnce(hooks, upstream, gate, identity, parsed.request, tier, speed)
  )
  if (shared) console.log('[gateway] format deduped (identical request in flight)')
  const answer = finishReq
    ? { ...(body as Record<string, unknown>), finished: finishOnServer((body as { text?: string }).text ?? '', parsed.request.context, finishReq) }
    : body
  return new Response(JSON.stringify(answer), { status: 200, headers: JSON_HEADERS })
}

const LAYOUT_CATEGORIES: readonly AppCategory[] = ['chat', 'email', 'document', 'code', 'terminal', 'browser', 'notes', 'unknown']
/** The longest text `/v1/layout` takes (about an hour of speech). */
export const LAYOUT_MAX_CHARS = 60_000

/**
 * `POST /v1/layout` — `{ "text": "...", "category": "document" }` → `{ text, outcome, detail?,
 * llmMs }`. Paragraphs and lists for a long dictation that is already formatted: the engine's
 * layoutText runs here against the instance's release model, so the desktop and Android apps
 * share one implementation. The model only marks where paragraphs and list items start, so the
 * words never change; anything that goes wrong answers the text as it was (`outcome` says why),
 * never an error, except for a request that is not one.
 */
export async function handleLayout(
  hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Murmur models')
  const upstream = readUpstreams(hooks.env).llm
  if (!upstream)
    return gatewayError(503, 'not_configured', 'This Murmur instance does not offer a managed formatting model')
  let input: { text?: unknown; category?: unknown; layout?: unknown }
  try {
    input = (await request.json()) as typeof input
  } catch {
    return gatewayError(400, 'bad_request', 'Body must be JSON')
  }
  if (!input || typeof input.text !== 'string')
    return gatewayError(400, 'bad_request', '"text" must be a string')
  if (input.text.length > LAYOUT_MAX_CHARS)
    return gatewayError(400, 'bad_request', `"text" is longer than ${LAYOUT_MAX_CHARS} characters`)
  const category: AppCategory = LAYOUT_CATEGORIES.includes(input.category as AppCategory)
    ? (input.category as AppCategory)
    : 'unknown'
  const text = input.text
  // The profile's layout (clients from v0.6.37 on): `minimal` never lays out, `structured` also in chat.
  const layout: Layout | undefined =
    input.layout === 'minimal' || input.layout === 'balanced' || input.layout === 'structured'
      ? input.layout
      : undefined
  const answer = (body: LayoutResult): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS })
  if (!wantsLayout(text, category, layout))
    return answer({ text, outcome: 'skipped', detail: 'short or chat/code/terminal', llmMs: 0 })

  const gate = await hooks.authorize({ identity, kind: 'llm', degradable: true })
  if (!gate.ok) return gateRefusal(hooks, gate, 'llm')
  if (gate.paused) return answer({ text, outcome: 'skipped', detail: 'fair use', llmMs: 0 })
  if (gate.provider.openForSec !== null)
    return answer({ text, outcome: 'skipped', detail: 'provider unavailable', llmMs: 0 })
  const admitted = admitFormat(gate.userId)
  if (!admitted.ok) return answer({ text, outcome: 'skipped', detail: 'rate_limited', llmMs: 0 })
  const { model } = chooseLlmModel(upstream, gate.plan, 'release', 'normal')
  const budgetMs = readUpstreamBudgets(hooks.env).formatMs
  let tokens = 0
  let failure: UpstreamFailure | null = null
  let laid: LayoutResult
  try {
    laid = await layoutText(
      text,
      category,
      async (messages, opts) => {
        const res = await upstreamChat(upstream, model, messages, opts, budgetMs)
        if (!res.ok) {
          failure = res.failure
          throw new UpstreamError(res.failure.message, res.failure.status, res.failure.code)
        }
        tokens += res.tokens
        return res.result
      },
      layout
    )
  } finally {
    releaseFormat(gate.userId)
  }
  if (tokens > 0) {
    await hooks.record({ userId: gate.userId, identity, kind: 'llm', tokens })
    await providerAnswered(hooks, 'llm', gate)
  }
  const failed = failure as UpstreamFailure | null
  if (failed?.unavailable) await hooks.providerFailed('llm', failed.unavailable.reason)
  console.log(
    `[gateway] layout plan=${gate.plan} outcome=${laid.outcome}${laid.detail ? ` detail=${laid.detail.slice(0, 80)}` : ''} tokens=${tokens} ms=${laid.llmMs}`
  )
  return answer(laid)
}

/**
 * `POST /v1/correct` (Ephemeris Quick Correct): `{ text, dictionary? }` in, `{ text, changed,
 * override }` out. The prompt and model are the server's; a `{...}` block in the text replaces the
 * prompt for that request. Not degradable: a correction the model did not make is an error, so the
 * client leaves the user's text alone.
 */
export async function handleCorrect(
  hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Quick Correct')
  const upstream = readUpstreams(hooks.env).llm
  if (!upstream) return gatewayError(503, 'not_configured', 'This instance does not offer Quick Correct')
  let input: { text?: unknown; dictionary?: unknown }
  try {
    input = (await request.json()) as typeof input
  } catch {
    return gatewayError(400, 'bad_request', 'Body must be JSON')
  }
  if (!input || typeof input.text !== 'string') return gatewayError(400, 'bad_request', '"text" must be a string')
  if (!input.text.trim()) return gatewayError(400, 'bad_request', '"text" is empty')
  if (input.text.length > CORRECT_MAX_CHARS)
    return gatewayError(400, 'bad_request', `"text" is longer than ${CORRECT_MAX_CHARS} characters`)
  const dictionary = Array.isArray(input.dictionary) ? input.dictionary.filter((t): t is string => typeof t === 'string') : []
  const parsed = parseOverride(input.text)
  const answer = (text: string): Response =>
    new Response(JSON.stringify({ text, changed: text !== input.text, override: parsed.override !== null }), {
      status: 200,
      headers: JSON_HEADERS
    })
  if (!parsed.text.trim()) return answer(input.text)

  const gate = await hooks.authorize({ identity, kind: 'llm' })
  if (!gate.ok) return gateRefusal(hooks, gate, 'llm')
  const { model } = chooseLlmModel(upstream, gate.plan, 'release', 'normal')
  const models = [...new Set([model, upstream.fallbackModel].filter((m): m is string => !!m))]
  const budgetMs = readUpstreamBudgets(hooks.env).formatMs
  const messages = correctionMessages(parsed, dictionary)
  const maxTokens = Math.min(MAX_COMPLETION_TOKENS, Math.ceil(parsed.text.length / 2) + 256)
  let failure: UpstreamFailure | null = null
  let rejected: string | null = null
  const started = Date.now()
  for (const m of models) {
    const res = await upstreamChat(upstream, m, messages, { temperature: 0.2, maxTokens }, budgetMs)
    if (!res.ok) {
      failure = res.failure
      continue
    }
    await hooks.record({ userId: gate.userId, identity, kind: 'llm', tokens: res.tokens || 1 })
    await providerAnswered(hooks, 'llm', gate)
    const text = cleanCorrection(res.result.text, input.text)
    console.log(`[gateway] correct plan=${gate.plan} chars=${parsed.text.length} override=${parsed.override !== null} ms=${Date.now() - started}`)
    if (!text) return gatewayError(502, 'upstream_error', 'The model returned nothing; your text was left as it was')
    // A plain correction (no {...} instruction) must still be the user's text. When the model
    // answered it instead (a reply, markdown, steps, much longer), try the next model, then refuse
    // so the client leaves the selection untouched.
    if (!parsed.override) {
      const verdict = guardCorrection(parsed.text, text)
      if (!verdict.ok) {
        rejected = verdict.reason
        console.log(`[gateway] correct rejected model=${m} reason=${verdict.reason}`)
        continue
      }
    }
    return answer(text)
  }
  if (rejected)
    return gatewayError(422, 'correction_rejected', 'The correction did not look like your text, so it was left as it was')
  return providerFailure(hooks, 'llm', failure!, Date.now() - started)
}

async function formatOnce(
  hooks: GatewayHooks,
  upstream: Upstream,
  gate: Allowed,
  identity: GatewayIdentity,
  request: Extract<ReturnType<typeof parseFormatRequest>, { ok: true }>['request'],
  tier: Tier,
  speed: SpeedMode
): Promise<Record<string, unknown>> {
  // Background pieces use the background pool; a release uses the fast or normal model, hedged
  // with the other one when it is slow.
  const { model, alternate } = chooseLlmModel(upstream, gate.plan, tier, speed)
  const hedgeMs = llmHedgeAfterMs(hooks.env)
  // Background pieces are not hedged (nobody is waiting on them), but a piece whose model failed
  // is asked of the hedge pool at once: a background pool in its rate-limit cooldown otherwise
  // fails every piece, the release then formats the whole dictation, and the failures count
  // against the breaker that the release itself is gated on.
  const failoverModel = tier === 'background' && upstream.hedgeModel && upstream.hedgeModel !== model ? upstream.hedgeModel : null
  const budgetMs = readUpstreamBudgets(hooks.env).formatMs
  const calls: CallTrace[] = []
  let tokens = 0
  /** Model round trips the provider answered; only those are usage. */
  let answered = 0
  // Assigned inside `complete`; typed through the assertion so the check below sees the union.
  let unavailable = null as UpstreamFailure | null
  const started = Date.now()
  // Someone is waiting on a release: every model call of this request (primary, hedge or failover,
  // strict retry, parallel pieces) shares one deadline, so a backup that hangs after the primary
  // failed cannot hold the text back past it. Background pieces keep the per-call budget.
  const deadline = tier === 'background' ? null : started + releaseFormatDeadlineMs(hooks.env)
  const ask = (m: string, messages: ChatMessage[], opts: ChatOptions): ReturnType<typeof upstreamChat> => {
    const toDeadline = deadline === null ? Infinity : deadline - Date.now()
    if (toDeadline < MIN_CALL_MS)
      return Promise.resolve({
        ok: false,
        failure: describeUpstreamOutcome('llm', { kind: 'timeout', attempts: 0, elapsedMs: 0 })
      })
    return upstreamChat(upstream, m, messages, opts, Math.min(budgetMs, toDeadline))
  }
  const canFailOver = (a: Awaited<ReturnType<typeof upstreamChat>>): boolean =>
    !a.ok && (a.failure.unavailable !== undefined || failoverWorthwhile(a.failure.status) || a.failure.code === 'upstream_error')
  const complete = async (messages: ChatMessage[], opts: ChatOptions): Promise<ChatResult> => {
    // Once the provider said it is busy or down, the rest of this request (other pieces, the
    // strict retry) does not ask it again.
    if (unavailable) throw new UpstreamError(unavailable.message, unavailable.status, unavailable.code)
    const callStarted = Date.now()
    const other = alternate ?? failoverModel
    // A release's last resort: when the hedge failed too, the fallback model gets what is left.
    const last =
      tier !== 'background' && upstream.fallbackModel && upstream.fallbackModel !== model && upstream.fallbackModel !== other
        ? upstream.fallbackModel
        : null
    let otherAnswered = other
    const askOther = async (): ReturnType<typeof upstreamChat> => {
      const first = await ask(other!, messages, opts)
      if (first.ok || !last || !canFailOver(first)) return first
      console.warn(`[gateway] format ${tier} hedge failed too; asking the fallback model`)
      const second = await ask(last, messages, opts)
      if (second.ok) otherAnswered = last
      return second.ok ? second : first
    }
    const { value: answer, hedged: didHedge, winner, failover } = await hedged(
      () => ask(model, messages, opts),
      other ? askOther : null,
      // A failover-only alternate is never started on time alone.
      alternate ? hedgeMs : failoverModel ? FAILOVER_ONLY_MS : null,
      (a) => a.ok,
      canFailOver
    )
    if (failover) console.warn(`[gateway] format ${tier} primary failed before the hedge; failed over, ${winner} won`)
    else if (didHedge) console.log(`[gateway] format hedged after ${hedgeMs} ms; ${winner} won`)
    calls.push({
      role: roleOf(upstream, winner === 'alternate' && otherAnswered ? otherAnswered : model),
      ms: Date.now() - callStarted,
      ok: answer.ok,
      ...(didHedge && !failover ? { hedged: true } : {}),
      ...(failover ? { failover: true } : {}),
      ...(answer.ok ? {} : { error: answer.failure.unavailable?.reason ?? String(answer.failure.status) })
    })
    if (!answer.ok) {
      if (answer.failure.unavailable) unavailable = answer.failure
      else console.warn(`[gateway] llm upstream -> ${answer.failure.status} ${answer.failure.code}`)
      throw new UpstreamError(answer.failure.message, answer.failure.status, answer.failure.code)
    }
    answered++
    tokens += answer.tokens
    return answer.result
  }
  // The breaker is open: the engine runs without the model and the answer says why, at once.
  const breakerOpen = async (): Promise<ChatResult> => {
    throw new UpstreamError(unavailableMessage('llm'), 503, 'provider_unavailable')
  }
  // Past Pro's soft fair-use cap the engine runs without a model: rule-based text, never an error.
  // Per-user caps: over them the engine runs without the model (rule-based text, at once).
  const wantsModel = !gate.paused && gate.provider.openForSec === null
  const admitted = wantsModel ? admitFormat(gate.userId) : null
  if (admitted && !admitted.ok)
    console.warn(`[gateway] format over the per-user ${admitted.reason} cap; rule-based text sent`)
  let formatted: Awaited<ReturnType<typeof formatTranscript>>
  try {
    formatted = await formatTranscript(
      { transcript: request.transcript, mode: 'smart', context: request.context },
      gate.paused ? null : !wantsModel ? breakerOpen : admitted?.ok ? complete : null
    )
  } finally {
    if (admitted?.ok) releaseFormat(gate.userId)
  }
  if (admitted && !admitted.ok)
    formatted = { ...formatted, status: { ...formatted.status, detail: 'rate_limited' } }
  if (answered > 0) await hooks.record({ userId: gate.userId, identity, kind: 'llm', tokens })
  if (unavailable?.unavailable) {
    const state = await hooks.providerFailed('llm', unavailable.unavailable.reason)
    console.warn(
      `[gateway] llm provider unavailable (${unavailable.unavailable.reason}${unavailable.detail ? `: ${unavailable.detail.slice(0, 120)}` : ''}) failures=${state.failures}${state.openForSec !== null ? ` breakerOpenSec=${state.openForSec}` : ''}; rule-based text sent`
    )
  } else if (answered > 0) {
    await providerAnswered(hooks, 'llm', gate)
  }
  const ms = Date.now() - started
  console.log(
    `[gateway] format plan=${gate.plan} tier=${tier} outcome=${formatted.status.outcome} attempts=${formatted.status.attempts} models=${calls.map((c) => `${c.role}${c.ok ? '' : '!'}:${c.ms}${c.failover ? ':failover' : c.hedged ? ':hedged' : ''}`).join(',') || 'none'} tokens=${tokens} paused=${gate.paused !== null} breakerOpen=${gate.provider.openForSec !== null} ms=${ms}`
  )
  const trace = { ms, calls, ...(gate.provider.openForSec !== null ? { breakerOpen: true } : {}) }
  return gate.paused
    ? {
        ...formatted,
        status: { ...formatted.status, detail: 'fair use' },
        limit: limitDetail(gate.paused, gate.plan, gate.planState, hooks.env),
        model: MURMUR_MODELS.llm,
        trace
      }
    : { ...formatted, model: MURMUR_MODELS.llm, trace }
}

class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string
  ) {
    super(message)
  }
}

/**
 * One chat completion against the instance's model within `budgetMs`, or the failure the engine
 * will report (through `UpstreamError`) and the gateway will count against the provider.
 */
async function upstreamChat(
  upstream: Upstream,
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions,
  budgetMs: number
): Promise<{ ok: true; result: ChatResult; tokens: number } | { ok: false; failure: UpstreamFailure }> {
  const bodyWith = (reasoning: boolean): string =>
    JSON.stringify({
      model,
      messages,
      temperature: opts.temperature ?? 0,
      max_tokens: Math.max(1, Math.min(MAX_COMPLETION_TOKENS, Math.floor(opts.maxTokens ?? 1024))),
      ...(reasoning && upstream.reasoningEffort ? { reasoning_effort: upstream.reasoningEffort } : {}),
      stream: false
    })
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (upstream.apiKey) headers.authorization = `Bearer ${upstream.apiKey}`
  const started = Date.now()
  let outcome = await callUpstream(
    `${upstream.baseUrl}/chat/completions`,
    () => ({ method: 'POST', headers, body: bodyWith(true) }),
    budgetMs
  )
  // An upstream that does not know reasoning_effort gets the call again without it.
  if (
    upstream.reasoningEffort &&
    outcome.kind === 'response' &&
    outcome.res.status === 400 &&
    /reasoning/i.test(outcome.text)
  ) {
    outcome = await callUpstream(
      `${upstream.baseUrl}/chat/completions`,
      () => ({ method: 'POST', headers, body: bodyWith(false) }),
      Math.max(1000, budgetMs - (Date.now() - started))
    )
  }
  if (outcome.kind !== 'response' || !outcome.res.ok)
    return { ok: false, failure: describeUpstreamOutcome('llm', outcome) }
  const text = outcome.text
  let json: {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> }; finish_reason?: string }>
    usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number }
  }
  try {
    json = JSON.parse(text)
  } catch {
    return {
      ok: false,
      failure: { status: 502, code: 'upstream_error', message: 'The model provider returned a malformed answer' }
    }
  }
  const choice = json.choices?.[0]
  const content = choice?.message?.content
  const answer = Array.isArray(content) ? content.map((c) => c.text ?? '').join('') : (content ?? '')
  return {
    ok: true,
    result: { text: answer, finishReason: choice?.finish_reason, model, usage: json.usage },
    tokens: tokensUsed(json.usage, bodyWith(false).length, text.length)
  }
}

// ---- one call for the release: speech, then formatting, on the edge ------------------------------

/** A release tail of at most this many new words is formatted by rules, not the model. */
export const SHORT_TAIL_WORDS = 6

/**
 * `POST /v1/dictate/release`: the end of a dictation in one round trip. Takes the same multipart
 * body as `/v1/audio/transcriptions`, plus optional fields:
 *
 *   prefix   text the tail continues (the already-formatted last sentence of the tail speculation);
 *            the transcript is seam-joined onto it before formatting
 *   format   JSON: the `/v1/format` request without `transcript` (its `context`); absent: no formatting
 *   join     JSON `{ parts, continues, strip? }`: the pieces formatted while recording. With a
 *            `format.finish`, the formatted tail (its copy of `strip` removed) is joined after them
 *            as joinPieces(parts + tail, continues) and the whole text finished: `whole` in the
 *            answer, so a streamed dictation needs no separate `/v1/finish` trip. The client uses
 *            it only when `whole.joined` is the text it would have finished itself.
 *
 * Answers `{ stt, transcript, format, rules }`: the speech answer as `/v1/audio/transcriptions`
 * gives it, the text that was formatted, the `/v1/format` answer (null without `format`), and
 * whether the short-tail rules ran instead of the model. Saves the phone's second round trip to
 * the edge between speech and formatting.
 */
export async function handleDictateRelease(
  hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Murmur models')
  const contentType = request.headers.get('content-type')
  if (!multipartBoundary(contentType)) return gatewayError(400, 'bad_request', 'Send multipart/form-data with a "file" part')
  const bytes = new Uint8Array(await request.arrayBuffer())
  let fields: Record<string, string[]>
  try {
    fields = parseMultipart(bytes, contentType).fields
  } catch (err) {
    return gatewayError(400, 'bad_request', err instanceof Error ? err.message : 'Malformed multipart body')
  }
  const started = Date.now()
  const sttHeaders = new Headers(request.headers)
  sttHeaders.delete(TIER_HEADER)
  const sttRes = await handleTranscriptions(
    hooks,
    identity,
    new Request(request.url, { method: 'POST', headers: sttHeaders, body: bytes })
  )
  if (!sttRes.ok) return sttRes
  const sttBody = await sttRes.text()
  let stt: { text?: unknown } & Record<string, unknown>
  try {
    stt = JSON.parse(sttBody) as typeof stt
  } catch {
    stt = { text: sttBody }
  }
  const sttMs = Date.now() - started
  const raw = typeof stt.text === 'string' ? stt.text.trim() : ''
  const prefix = (fields.prefix?.[0] ?? '').trim()
  const transcript = prefix ? joinSeam(prefix, raw).text : raw
  const headers: Record<string, string> = { ...JSON_HEADERS }
  for (const h of [SPEED_HEADER, SPEED_FALLBACK_HEADER]) {
    const v = sttRes.headers.get(h)
    if (v) headers[h] = v
  }
  const formatRaw = fields.format?.[0]
  let format: unknown = null
  let rules = false
  let finished: unknown = null
  let whole: unknown = null
  if (formatRaw && transcript) {
    let fmt: Record<string, unknown>
    try {
      fmt = JSON.parse(formatRaw) as Record<string, unknown>
    } catch {
      return gatewayError(400, 'bad_request', '"format" must be JSON')
    }
    // Ephemeris clients ask for the finished text too (fmt.finish): dictionary, casing, snippets
    // and the trailing space applied here, so the phone only inserts what comes back.
    const finishReq = parseFinishRequest(fmt.finish)
    const fmtCtx = parseFormatRequest({ ...fmt, transcript })
    const finishFormat = (): void => {
      const text = (format as { text?: unknown } | null)?.text
      if (finishReq && fmtCtx.ok && typeof text === 'string')
        finished = finishOnServer(text, fmtCtx.request.context, finishReq)
    }
    const body = { ...fmt, transcript }
    if (raw && countWords(raw) <= SHORT_TAIL_WORDS) {
      // A few words after a formatted sentence: rule-based text is as good and ~0.5 s sooner.
      const parsed = parseFormatRequest(body)
      if (!parsed.ok) return gatewayError(400, 'bad_request', parsed.message)
      format = {
        ...(await formatTranscript({ transcript, mode: 'smart', context: parsed.request.context }, null)),
        model: MURMUR_MODELS.llm
      }
      rules = true
    } else if (raw) {
      const fmtHeaders = new Headers({ 'content-type': 'application/json' })
      const auth = request.headers.get('authorization')
      if (auth) fmtHeaders.set('authorization', auth)
      const res = await handleFormat(
        hooks,
        identity,
        new Request(request.url, { method: 'POST', headers: fmtHeaders, body: JSON.stringify(body) })
      )
      format = res.ok ? await res.json() : null
    }
    finishFormat()
    whole = finishWhole(fields.join?.[0], format, finishReq, fmtCtx.ok ? fmtCtx.request.context : null)
  }
  const totalMs = Date.now() - started
  console.log(
    `[gateway] release sttMs=${sttMs} formatMs=${totalMs - sttMs} totalMs=${totalMs} words=${countWords(raw)} rules=${rules} formatted=${format !== null}`
  )
  let sttTrace: unknown = null
  try {
    sttTrace = JSON.parse(sttRes.headers.get(TRACE_HEADER) ?? 'null')
  } catch {
    sttTrace = null
  }
  // Where the release's time went, for the client's per-dictation diagnostics.
  const timing = { sttMs, formatMs: totalMs - sttMs, totalMs, stt: sttTrace }
  return new Response(JSON.stringify({ stt, transcript, format, rules, timing, ...(finished ? { finished } : {}), ...(whole ? { whole } : {}) }), { status: 200, headers })
}

/**
 * The whole streamed dictation finished in the release call (see `join` on handleDictateRelease):
 * null when the client sent no join, asked for no finish, or the tail has no formatted text.
 */
export function finishWhole(
  joinRaw: string | undefined,
  format: unknown,
  finishReq: FinishRequest | null,
  context: FormatContext | null
): ({ joined: string } & ReturnType<typeof finishOnServer>) | null {
  if (!joinRaw || !finishReq || !context) return null
  const tail = (format as { text?: unknown } | null)?.text
  if (typeof tail !== 'string') return null
  let join: { parts?: unknown; continues?: unknown; strip?: unknown }
  try {
    join = JSON.parse(joinRaw) as typeof join
  } catch {
    return null
  }
  if (!Array.isArray(join.parts) || !join.parts.every((p) => typeof p === 'string')) return null
  const continues = Array.isArray(join.continues) ? join.continues.map((c) => c === true) : []
  const last = typeof join.strip === 'string' && join.strip ? stripEcho(tail, join.strip) : tail
  const joined = joinPieces([...(join.parts as string[]), last], continues).text
  return { joined, ...finishOnServer(joined, context, finishReq) }
}

/**
 * The text engine's `finish` on the server: what goes in the field, with the dictionary's
 * spellings, the profile's casing, snippets expanded (on the user's wall clock) and the trailing
 * space. `{ text, stages, snippetsExpanded }`.
 */
export function finishOnServer(
  text: string,
  context: FormatContext,
  req: FinishRequest,
  nowMs: number = Date.now()
): { text: string; stages: string[]; snippetsExpanded: string[] } {
  const done = finish(text, {
    category: context.category,
    dictionary: context.dictionary ?? [],
    trailingSpace: req.trailingSpace,
    snippets: req.snippets,
    snippetContext: { now: new Date(nowMs + req.utcOffsetMinutes * 60_000), clipboard: req.clipboard },
    casing: req.casing,
    precedingText: context.precedingText
  })
  return { text: done.text, stages: done.stages, snippetsExpanded: done.snippetsExpanded }
}

/** The longest text `/v1/finish` takes. */
export const FINISH_MAX_CHARS = 60_000

/**
 * `POST /v1/finish` — `{ text, context, finish }` -> `{ text, stages, snippetsExpanded }`. The last
 * step of a dictation on the server: the formatted (and laid-out) text with the dictionary's
 * spellings, the profile's casing, snippets and the trailing space applied. No model, nothing
 * billed; signed-in accounts only. Ephemeris clients call it so no feature runs on the device.
 */
export async function handleFinish(
  _hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use Murmur models')
  let input: Record<string, unknown>
  try {
    input = (await request.json()) as Record<string, unknown>
  } catch {
    return gatewayError(400, 'bad_request', 'Body must be JSON')
  }
  if (!input || typeof input.text !== 'string') return gatewayError(400, 'bad_request', '"text" must be a string')
  if (input.text.length > FINISH_MAX_CHARS)
    return gatewayError(400, 'bad_request', `"text" is longer than ${FINISH_MAX_CHARS} characters`)
  const parsed = parseFormatRequest({ transcript: '', context: input.context })
  if (!parsed.ok) return gatewayError(400, 'bad_request', parsed.message)
  const req = parseFinishRequest(input.finish ?? {})!
  return new Response(JSON.stringify(finishOnServer(input.text, parsed.request.context, req)), {
    status: 200,
    headers: JSON_HEADERS
  })
}

// ---- Ephemeris agent: Anthropic Messages, tools passed through ---------------------------------

/** The fields of an Anthropic Messages request that go to Anthropic as sent. */
const MESSAGES_PASSTHROUGH = [
  'messages',
  'system',
  'tools',
  'tool_choice',
  'temperature',
  'top_p',
  'top_k',
  'stop_sequences',
  'thinking',
  'stream'
] as const

/** The model behind the Ephemeris agent: EPHEMERIS_AGENT_MODEL, else this default. */
export const DEFAULT_AGENT_MODEL = 'claude-sonnet-5-5'

export function agentModel(env: Record<string, string | undefined>): string {
  return (env.EPHEMERIS_AGENT_MODEL ?? '').trim() || DEFAULT_AGENT_MODEL
}

/** The largest `max_tokens` an agent turn may ask for. */
export const AGENT_MAX_TOKENS = 16_384

/**
 * `POST /v1/messages` — the Ephemeris agent's model calls, in Anthropic Messages format, with tools.
 * The client signs in with its Clerk session (no Anthropic key on the device); the request goes to
 * Anthropic with the instance's EPHEMERIS_ANTHROPIC_API_KEY, under the account's formatting
 * allowance. Streaming answers are piped through as they arrive.
 */
export async function handleMessages(
  hooks: GatewayHooks,
  identity: GatewayIdentity | null,
  request: Request,
  fetcher: typeof fetch = (input, init) => fetch(input, init)
): Promise<Response> {
  if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use the Ephemeris agent')
  const key = (hooks.env.EPHEMERIS_ANTHROPIC_API_KEY ?? '').trim()
  const llm = readUpstreams(hooks.env).llm
  if (!key && !llm) return gatewayError(503, 'not_configured', 'This instance does not offer the Ephemeris agent model')
  let input: Record<string, unknown>
  try {
    input = (await request.json()) as Record<string, unknown>
  } catch {
    return gatewayError(400, 'bad_request', 'Body must be JSON')
  }
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return gatewayError(400, 'bad_request', 'Body must be a JSON object')
  if (!Array.isArray(input.messages) || input.messages.length === 0)
    return gatewayError(400, 'bad_request', '"messages" must be a non-empty array')

  const gate = await hooks.authorize({ identity, kind: 'llm' })
  if (!gate.ok) return gateRefusal(hooks, gate, 'llm')
  const requestedMax = typeof input.max_tokens === 'number' ? input.max_tokens : 4096
  const maxTokens = Math.max(1, Math.min(AGENT_MAX_TOKENS, Math.floor(requestedMax)))
  if (key) return anthropicMessages(hooks, gate, identity, request, input, key, maxTokens, fetcher)
  return llmMessages(hooks, gate, identity, llm!, input, maxTokens, fetcher)
}

/** The name clients see for the agent model, whatever runs behind it. */
export const EPHEMERIS_AGENT_ALIAS = 'ephemeris'

/**
 * The agent on the managed formatting provider (the default): the Messages request becomes a chat
 * completion with tools, sent with the provider key the gateway already holds, and the answer comes
 * back as a Messages answer. The server picks the model (EPHEMERIS_AGENT_LLM_MODEL, else the
 * provider's own) and falls back to the hedge and fallback models when one fails.
 */
async function llmMessages(
  hooks: GatewayHooks,
  gate: Allowed,
  identity: GatewayIdentity,
  upstream: Upstream,
  input: Record<string, unknown>,
  maxTokens: number,
  fetcher: typeof fetch
): Promise<Response> {
  const chat = toChatRequest(input)
  chat.max_tokens = Math.min(maxTokens, MAX_COMPLETION_TOKENS)
  const first = (hooks.env.EPHEMERIS_AGENT_LLM_MODEL ?? '').trim() || upstream.model
  const models = [...new Set([first, upstream.hedgeModel, upstream.fallbackModel].filter((m): m is string => !!m))]
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (upstream.apiKey) headers.authorization = `Bearer ${upstream.apiKey}`
  let lastStatus = 0
  for (const model of models) {
    const started = Date.now()
    let res: Response
    try {
      res = await fetcher(`${upstream.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...chat, model }),
        signal: AbortSignal.timeout(90_000)
      })
    } catch (err) {
      console.warn(`[gateway] agent ${model} failed: ${err instanceof Error ? err.message : err}`)
      continue
    }
    if (!res.ok) {
      lastStatus = res.status
      console.warn(`[gateway] agent ${model} answered ${res.status} in ${Date.now() - started} ms`)
      await res.body?.cancel()
      continue
    }
    let json: Record<string, unknown>
    try {
      json = (await res.json()) as Record<string, unknown>
    } catch {
      continue
    }
    const message = toAnthropicMessage(json, EPHEMERIS_AGENT_ALIAS)
    const usage = message.usage as { input_tokens: number; output_tokens: number }
    await hooks.record({ userId: gate.userId, identity, kind: 'llm', tokens: usage.input_tokens + usage.output_tokens || 1 })
    console.log(`[gateway] agent model=${model} upstreamMs=${Date.now() - started}`)
    if (input.stream === true)
      return new Response(messageAsEventStream(message), {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }
      })
    return new Response(JSON.stringify(message), { status: 200, headers: JSON_HEADERS })
  }
  console.error(`[gateway] agent: every model failed (last status ${lastStatus})`)
  return gatewayError(503, 'provider_unavailable', 'The agent model is briefly unavailable; try again shortly')
}

/** With EPHEMERIS_ANTHROPIC_API_KEY set: straight to Anthropic, streaming piped through. */
async function anthropicMessages(
  hooks: GatewayHooks,
  gate: Allowed,
  identity: GatewayIdentity,
  request: Request,
  input: Record<string, unknown>,
  key: string,
  maxTokens: number,
  fetcher: typeof fetch
): Promise<Response> {
  // The server picks the model; whatever the client names is ignored.
  const outbound: Record<string, unknown> = { model: agentModel(hooks.env) }
  for (const k of MESSAGES_PASSTHROUGH) if (input[k] !== undefined) outbound[k] = input[k]
  outbound.max_tokens = maxTokens
  const body = JSON.stringify(outbound)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': request.headers.get('anthropic-version') ?? '2023-06-01'
  }
  const beta = request.headers.get('anthropic-beta')
  if (beta) headers['anthropic-beta'] = beta
  const base = (hooks.env.EPHEMERIS_ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '')
  let res: Response
  try {
    res = await fetcher(`${base}/v1/messages`, { method: 'POST', headers, body })
  } catch (err) {
    console.error(`[gateway] messages upstream failed: ${err instanceof Error ? err.message : err}`)
    return gatewayError(503, 'provider_unavailable', 'The agent model is briefly unavailable; try again shortly')
  }
  const passHeaders: Record<string, string> = {
    'content-type': res.headers.get('content-type') ?? 'application/json',
    'cache-control': 'no-store'
  }
  if (outbound.stream === true && res.ok && res.body) {
    await hooks.record({ userId: gate.userId, identity, kind: 'llm', tokens: Math.ceil(body.length / 4) })
    return new Response(res.body, { status: res.status, headers: passHeaders })
  }
  const text = await res.text()
  if (res.ok) {
    let tokens = Math.ceil((body.length + text.length) / 4)
    try {
      const usage = (JSON.parse(text) as { usage?: { input_tokens?: number; output_tokens?: number } }).usage
      if (usage) tokens = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
    } catch {
      // keep the estimate
    }
    await hooks.record({ userId: gate.userId, identity, kind: 'llm', tokens })
  }
  return new Response(text, { status: res.status, headers: passHeaders })
}
