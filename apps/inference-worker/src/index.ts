import {
  handleChatCompletions,
  handleDictateRelease,
  handleFinish,
  handleFormat,
  handleCorrect,
  handleLayout,
  handleMessages,
  handleModels,
  handleTranscriptions,
  type Gate,
  type GatewayHooks
} from '../../../packages/backend/convex/lib/gatewayCore'
import { gatewayError, type GatewayIdentity } from '../../../packages/backend/convex/lib/inference'
import { verifyClerkToken } from './clerk'
import {
  flushUsage,
  grantFor,
  setUsageRecovery,
  providerFailed,
  providerRecovered,
  providerState,
  queueUsage,
  type ConvexLink,
  USAGE_FLUSH_MS
} from './state'
import { handleTimelineAudio, handleTimelineObject, handleTimelineRefine, kvTimelineLimit, sweepTimelineObjects, type TimelineStore } from './timeline'
import { replayUsage, spillUsage, type UsageKv } from './usage-kv'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Murmur's managed inference gateway on Cloudflare Workers. Same OpenAI-compatible routes and the
 * same handlers (packages/backend/convex/lib/gatewayCore.ts) as the Convex HTTP actions it
 * replaces, so clients only change the base URL:
 *
 *   GET  /v1/models
 *   POST /v1/audio/transcriptions
 *   POST /v1/chat/completions
 *   POST /v1/format
 *   POST /v1/layout
 *
 * The bearer token is the same Clerk session JWT the apps already send, verified here against
 * Clerk's JWKS. Convex is asked for an account's allowance at most once every five minutes per
 * colo (/worker/grant, kept in the isolate and in the Cache API) and hears about usage in batches
 * (/worker/usage); the audio and the provider round trips never touch Convex.
 */

export interface Env {
  CLERK_JWT_ISSUER_DOMAIN: string
  CONVEX_SITE_URL: string
  MURMUR_WORKER_SECRET: string
  /** Home-lab timeline store. Both unset means audio is not kept; transcripts still save. */
  TIMELINE_STORE_URL?: string
  TIMELINE_STORE_SECRET?: string
  /** Comma-separated Clerk user ids allowed to transcribe while Convex is down. Empty disables bypass. */
  BYPASS_ALLOWED_USERS?: string
  BYPASS_RATE_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> }
  USAGE_KV?: UsageKv
  [key: string]: string | UsageKv | { limit(options: { key: string }): Promise<{ success: boolean }> } | undefined
}

interface Ctx {
  waitUntil(promise: Promise<unknown>): void
}

function timelineStore(env: Env): TimelineStore | null {
  const url = (env.TIMELINE_STORE_URL ?? '').trim()
  const secret = env.TIMELINE_STORE_SECRET ?? ''
  if (!url || secret.length < 32) return null
  return { url, secret }
}

const memoryWindows = new Map<string, { at: number; count: number }>()

function allowlist(env: Env): Set<string> {
  return new Set((env.BYPASS_ALLOWED_USERS ?? '').split(',').map((id) => id.trim()).filter(Boolean))
}

async function bypassLimit(env: Env, subject: string): Promise<boolean> {
  if (env.BYPASS_RATE_LIMIT) {
    const { success } = await env.BYPASS_RATE_LIMIT.limit({ key: subject })
    return success
  }
  const now = Date.now()
  const window = memoryWindows.get(subject)
  if (!window || now - window.at >= 60_000) {
    memoryWindows.set(subject, { at: now, count: 1 })
    return true
  }
  window.count += 1
  return window.count <= 30
}

function hooksFor(env: Env, link: ConvexLink, ctx: Ctx): GatewayHooks {
  const users = allowlist(env)
  const bypass = {
    allowed: (identity: GatewayIdentity) => users.has(identity.subject),
    limit: (subject: string) => bypassLimit(env, subject)
  }
  if (env.USAGE_KV) {
    setUsageRecovery(
      async () => {
        await replayUsage(env.USAGE_KV!, link)
      },
      (records) => spillUsage(env.USAGE_KV!, records)
    )
  }
  return {
    env: env as GatewayHooks['env'],
    access: async (identity) => {
      const grant = await grantFor(link, identity, Date.now(), bypass)
      return grant.ok ? grant.planState : 'testing'
    },
    authorize: async ({ identity, kind, degradable }): Promise<Gate> => {
      const grant = await grantFor(link, identity, Date.now(), bypass)
      if (!grant.ok) return { ok: false, plan: 'testing', planState: 'testing', denied: 'private_testing' }
      const { plan, planState } = grant
      let paused = null
      if (kind === 'stt') {
        if (grant.stt) return { ok: false, plan, planState, refusal: grant.stt }
      } else if (degradable) {
        if (grant.format.refusal) return { ok: false, plan, planState, refusal: grant.format.refusal }
        paused = grant.format.paused
      } else if (grant.llm) {
        return { ok: false, plan, planState, refusal: grant.llm }
      }
      const provider = providerState(kind)
      if (provider.openForSec !== null && degradable !== true)
        return { ok: false, plan, planState, unavailable: { retryAfterSec: provider.openForSec } }
      return { ok: true, userId: identity.subject, plan, planState, paused, provider }
    },
    record: async ({ identity, kind, seconds, tokens, words }) => {
      const due = queueUsage({ clerkId: identity.subject, kind, seconds, tokens, words, at: Date.now() })
      if (due === 'now') ctx.waitUntil(flushUsage(link))
      // The first record of a batch keeps the isolate around long enough to send it with whatever
      // else arrives meanwhile, so a quiet isolate never sits on usage.
      else if (due === 'later') ctx.waitUntil(delay(USAGE_FLUSH_MS).then(() => flushUsage(link)))
    },
    providerFailed: async (kind) => providerFailed(kind),
    providerRecovered: async (kind) => providerRecovered(kind)
  }
}

/**
 * workerd's global fetch must be called with no receiver: stored on an object and called as
 * link.fetcher(...) it throws "Illegal invocation: function called with incorrect this
 * reference", which failed every /worker/grant call in 0.6.9. Wrap it so it never travels detached.
 */
const boundFetch: typeof fetch = (input, init) => fetch(input, init)

export async function handle(request: Request, env: Env, ctx: Ctx, fetcher: typeof fetch = boundFetch): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '')
  if (path === '' || path === '/health') return new Response('ok', { status: 200 })
  // Prewarm, sent by the apps when recording starts: this isolate opens its connection to the model
  // proxy and, with a session token, refreshes the account's grant, so the release pays neither.
  if (path === '/v1/warm') {
    ctx.waitUntil(warm(request, env, fetcher))
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
  }
  if (path === '/v1/timeline/object' && request.method === 'GET') {
    if (!env.CLERK_JWT_ISSUER_DOMAIN) return gatewayError(503, 'not_configured', 'This Murmur inference gateway is not configured')
    let who: Awaited<ReturnType<typeof verifyClerkToken>>
    try {
      who = await verifyClerkToken(request.headers.get('authorization'), env.CLERK_JWT_ISSUER_DOMAIN, fetcher)
    } catch (err) {
      console.error(`[worker] cannot verify sessions: ${err instanceof Error ? err.message : err}`)
      return gatewayError(503, 'provider_unavailable', 'Murmur cannot check your session right now; try again shortly')
    }
    return await handleTimelineObject(request, timelineStore(env), who, fetcher)
  }
  if (!env.CLERK_JWT_ISSUER_DOMAIN || !env.CONVEX_SITE_URL || !env.MURMUR_WORKER_SECRET)
    return gatewayError(503, 'not_configured', 'This Murmur inference gateway is not configured')

  const link: ConvexLink = { siteUrl: env.CONVEX_SITE_URL, secret: env.MURMUR_WORKER_SECRET, fetcher }
  let identity: GatewayIdentity | null
  try {
    identity = await verifyClerkToken(request.headers.get('authorization'), env.CLERK_JWT_ISSUER_DOMAIN, fetcher)
  } catch (err) {
    console.error(`[worker] cannot verify sessions: ${err instanceof Error ? err.message : err}`)
    return gatewayError(503, 'provider_unavailable', 'Murmur cannot check your session right now; try again shortly')
  }
  const hooks = hooksFor(env, link, ctx)
  try {
    if (path === '/v1/models' && request.method === 'GET') return await handleModels(hooks, identity)
    if (request.method !== 'POST') return gatewayError(404, 'bad_request', 'Not found')
    if (path === '/v1/audio/transcriptions') return await handleTranscriptions(hooks, identity, request)
    if (path === '/v1/chat/completions') return await handleChatCompletions(hooks, identity, request)
    if (path === '/v1/format') return await handleFormat(hooks, identity, request)
    if (path === '/v1/layout') return await handleLayout(hooks, identity, request)
    if (path === '/v1/correct') return await handleCorrect(hooks, identity, request)
    if (path === '/v1/messages/count_tokens') {
      // An estimate (about four characters a token): the agent only uses it to budget its context.
      if (!identity) return gatewayError(401, 'unauthorized', 'Sign in to use the Ephemeris agent')
      const text = await request.text()
      return new Response(JSON.stringify({ input_tokens: Math.ceil(text.length / 4) }), { headers: { 'content-type': 'application/json' } })
    }
    if (path === '/v1/messages') return await handleMessages(hooks, identity, request, fetcher)
    if (path === '/v1/dictate/release') return await handleDictateRelease(hooks, identity, request)
    if (path === '/v1/finish') return await handleFinish(hooks, identity, request)
    if (path === '/v1/timeline/audio')
      return await handleTimelineAudio(request, timelineStore(env), link, hooks, identity, env.USAGE_KV ? kvTimelineLimit(env.USAGE_KV) : null)
    if (path === '/v1/timeline/refine') return await handleTimelineRefine(request, timelineStore(env), link, hooks, identity)
    return gatewayError(404, 'bad_request', 'Not found')
  } catch (err) {
    // Still failing here means Convex is down and this Clerk user is not on the bypass allowlist.
    console.error(`[worker] ${path} failed: ${err instanceof Error ? err.message : err}`)
    return gatewayError(503, 'provider_unavailable', 'Murmur models are briefly unavailable; try again shortly')
  }
}

async function warm(request: Request, env: Env, fetcher: typeof fetch): Promise<void> {
  const base = String(env.MURMUR_INFERENCE_STT_URL ?? '').replace(/\/+$/, '')
  const jobs: Promise<unknown>[] = []
  if (base) jobs.push(fetcher(`${base}/models`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.body?.cancel()))
  const auth = request.headers.get('authorization')
  if (auth && env.CLERK_JWT_ISSUER_DOMAIN && env.CONVEX_SITE_URL && env.MURMUR_WORKER_SECRET) {
    jobs.push(
      (async () => {
        const identity = await verifyClerkToken(auth, env.CLERK_JWT_ISSUER_DOMAIN, fetcher)
        if (identity) await grantFor({ siteUrl: env.CONVEX_SITE_URL, secret: env.MURMUR_WORKER_SECRET, fetcher }, identity)
      })()
    )
  }
  await Promise.allSettled(jobs)
}

export async function scheduled(_event: unknown, env: Env, ctx: Ctx): Promise<void> {
  const store = timelineStore(env)
  if (!store || !env.CONVEX_SITE_URL || !env.MURMUR_WORKER_SECRET) return
  const link: ConvexLink = { siteUrl: env.CONVEX_SITE_URL, secret: env.MURMUR_WORKER_SECRET, fetcher: boundFetch }
  ctx.waitUntil(sweepTimelineObjects(store, link))
}

export default {
  fetch: (request: Request, env: Env, ctx: Ctx) => handle(request, env, ctx),
  scheduled
}
