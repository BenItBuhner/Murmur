import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, internal } from '../convex/_generated/api'
import {
  MAX_TRANSCRIPT_CHARS,
  SPEED_FALLBACK_HEADER,
  SPEED_HEADER,
  chooseSttModel,
  clipSeconds,
  measuredSeconds,
  oggOpusSeconds,
  describeUpstreamFailure,
  modelsPayload,
  multipartBoundary,
  parseFormatRequest,
  parseMultipart,
  parseSpeedMode,
  readUpstreams,
  speedModesFor,
  subjectOf,
  tokensUsed,
  upstreamModelFor,
  upstreamRejectedModel,
  wavInfo
} from '../convex/lib/inference'
import { MAX_CLIP_SECONDS, PLANS, TRIAL_MS, usagePeriod } from '../convex/lib/plans'
import { resetModelHealth } from '../convex/lib/upstream'
import {
  FAST_ENV,
  FAST_MODEL,
  LLM_ENV,
  STT_ENV,
  ada,
  bob,
  jsonResponse,
  makeWav,
  setup,
  sttRequest,
  stubEnv,
  stubFetch
} from './helpers'

// The gateway remembers release models that just failed; each test starts with none.
beforeEach(() => resetModelHealth())

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('inference helpers', () => {
  it('reads upstream configuration from the environment', () => {
    expect(readUpstreams({})).toEqual({ stt: null, llm: null })
    expect(readUpstreams({ MURMUR_INFERENCE_STT_URL: 'https://x', MURMUR_INFERENCE_STT_MODEL: '' }).stt).toBeNull()
    expect(readUpstreams({ MURMUR_INFERENCE_STT_URL: 'ftp://x', MURMUR_INFERENCE_STT_MODEL: 'm' }).stt).toBeNull()
    const both = readUpstreams({ ...STT_ENV, ...LLM_ENV })
    expect(both.stt).toEqual({
      baseUrl: 'https://stt.example.test/v1',
      apiKey: 'sk-stt-secret',
      model: 'whisper-large-v3-turbo',
      proModel: undefined,
      fastModel: undefined
    })
    expect(both.llm?.proModel).toBe('openai/gpt-oss-120b')
    expect(upstreamModelFor(both.llm!, 'free')).toBe('openai/gpt-oss-20b')
    expect(upstreamModelFor(both.llm!, 'pro')).toBe('openai/gpt-oss-120b')
    expect(upstreamModelFor(both.stt!, 'pro')).toBe('whisper-large-v3-turbo')
    expect(modelsPayload(both).data.map((m) => m.id)).toEqual(['murmur-transcribe', 'murmur-format'])
    expect(modelsPayload(readUpstreams(STT_ENV)).data.map((m) => m.id)).toEqual(['murmur-transcribe'])
  })

  it('reads the fast speech model and tells which speed modes the instance offers', () => {
    const plain = readUpstreams(STT_ENV).stt!
    expect(plain.fastModel).toBeUndefined()
    expect(speedModesFor(plain)).toEqual(['normal'])
    expect(speedModesFor(null)).toEqual([])
    expect(readUpstreams({ ...STT_ENV, MURMUR_INFERENCE_STT_FAST_MODEL: '   ' }).stt!.fastModel).toBeUndefined()
    const fast = readUpstreams({ ...STT_ENV, ...FAST_ENV }).stt!
    expect(fast.fastModel).toBe(FAST_MODEL)
    expect(speedModesFor(fast)).toEqual(['normal', 'fast'])
    // Formatting has a fast model too (the release in Fast mode), and both kinds a background one.
    expect(readUpstreams({ ...LLM_ENV, MURMUR_INFERENCE_LLM_FAST_MODEL: 'x' }).llm!.fastModel).toBe('x')
    expect(readUpstreams({ ...LLM_ENV, MURMUR_INFERENCE_LLM_BG_MODEL: 'bg' }).llm!.bgModel).toBe('bg')
    expect(modelsPayload(readUpstreams({ ...STT_ENV, ...FAST_ENV })).data[0].speed_modes).toEqual(['normal', 'fast'])
    expect(modelsPayload(readUpstreams({ ...STT_ENV, ...LLM_ENV })).data).toMatchObject([
      { id: 'murmur-transcribe', speed_modes: ['normal'] },
      { id: 'murmur-format' }
    ])
    expect(modelsPayload(readUpstreams({ ...STT_ENV, ...LLM_ENV })).data[1]).not.toHaveProperty('speed_modes')
  })

  it('parses the speed field: absent is normal, anything but a mode is refused', () => {
    expect(parseSpeedMode(undefined)).toBe('normal')
    expect(parseSpeedMode('')).toBe('normal')
    expect(parseSpeedMode('normal')).toBe('normal')
    expect(parseSpeedMode('fast')).toBe('fast')
    expect(parseSpeedMode(' Fast ')).toBe('fast')
    expect(parseSpeedMode('turbo')).toBeNull()
    expect(parseSpeedMode('fastest')).toBeNull()
  })

  it('picks the model for a speed within the tier, and marks a fast request the instance cannot serve', () => {
    const plain = readUpstreams({ ...STT_ENV, MURMUR_INFERENCE_STT_PRO_MODEL: 'whisper-pro' }).stt!
    const fast = readUpstreams({ ...STT_ENV, ...FAST_ENV, MURMUR_INFERENCE_STT_PRO_MODEL: 'whisper-pro' }).stt!
    // Normal: exactly what the tier got before speed modes existed.
    expect(chooseSttModel(plain, 'free', 'normal')).toEqual({ model: 'whisper-large-v3-turbo', speed: 'normal' })
    expect(chooseSttModel(plain, 'pro', 'normal')).toEqual({ model: 'whisper-pro', speed: 'normal' })
    expect(chooseSttModel(fast, 'unlimited', 'normal')).toEqual({ model: 'whisper-pro', speed: 'normal' })
    // Fast: the one fast model for every tier, with the tier's model at hand for the fallback.
    expect(chooseSttModel(fast, 'free', 'fast')).toEqual({
      model: FAST_MODEL,
      speed: 'fast',
      normalModel: 'whisper-large-v3-turbo'
    })
    expect(chooseSttModel(fast, 'pro', 'fast')).toEqual({ model: FAST_MODEL, speed: 'fast', normalModel: 'whisper-pro' })
    // Fast without a fast model: the tier's model, reported as a fallback.
    expect(chooseSttModel(plain, 'free', 'fast')).toEqual({
      model: 'whisper-large-v3-turbo',
      speed: 'normal',
      fallback: 'not_configured'
    })
    expect(chooseSttModel(plain, 'pro', 'fast')).toEqual({ model: 'whisper-pro', speed: 'normal', fallback: 'not_configured' })
  })

  it('tells a provider that does not know the fast model from every other failure', () => {
    const m = 'transcribe-1-fast'
    // OpenAI and Groq: a 400/404 with the model_not_found code, or the model named as missing.
    expect(
      upstreamRejectedModel(
        404,
        `{"error":{"message":"The model \`${m}\` does not exist or you do not have access to it.","type":"invalid_request_error","param":null,"code":"model_not_found"}}`,
        m
      )
    ).toBe(true)
    expect(upstreamRejectedModel(400, `{"error":{"message":"nope","code":"model_not_found"}}`, m)).toBe(true)
    expect(upstreamRejectedModel(400, `{"error":{"message":"Unknown value","param":"model"}}`, m)).toBe(true)
    expect(upstreamRejectedModel(400, `{"error":{"message":"The model \`${m}\` does not exist."}}`, m)).toBe(true)
    expect(upstreamRejectedModel(422, `{"detail":"Model '${m}' is not found","message":"Model '${m}' is not found"}`, m)).toBe(true)
    expect(upstreamRejectedModel(400, `model ${m} has been retired`, m)).toBe(true)
    expect(upstreamRejectedModel(400, `{"error":"unknown model: ${m}"}`, m)).toBe(true)
    // vLLM, LocalAI, Speaches: a 404 whatever the body.
    expect(upstreamRejectedModel(404, `{"object":"error","message":"The model \`${m}\` does not exist.","type":"NotFoundError"}`, m)).toBe(true)
    expect(upstreamRejectedModel(404, 'Not Found', m)).toBe(true)
    // Real answers: credentials, rate limits, outages, and a parameter the model rejects.
    expect(upstreamRejectedModel(401, `{"error":{"message":"Invalid API key"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(429, `{"error":{"message":"model ${m} is not available right now, slow down"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(500, `{"error":{"message":"model ${m} does not exist"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(503, 'model unavailable', m)).toBe(false)
    expect(upstreamRejectedModel(400, `{"error":{"message":"timestamp_granularities is not supported for model ${m}"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(400, `{"error":{"message":"response_format verbose_json is not available for ${m}"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(400, `{"error":{"message":"Unsupported language 'xx' for model ${m}"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(400, `{"error":{"message":"Invalid file format. Supported formats: wav, mp3"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(400, `{"error":{"message":"Audio file is too long"}}`, m)).toBe(false)
    expect(upstreamRejectedModel(400, 'Bad Request', m)).toBe(false)
  })

  it('parses multipart bodies produced by the Fetch API, binary parts intact', async () => {
    const wav = makeWav(1.5)
    const init = await sttRequest(wav, {
      language: 'en',
      prompt: 'Wispr Flow, naïve café — “quotes”',
      'timestamp_granularities[]': ['word', 'segment']
    })
    const contentType = (init.headers as Record<string, string>)['content-type']
    expect(multipartBoundary(contentType)).toBeTruthy()
    expect(multipartBoundary('application/json')).toBeNull()
    const parsed = parseMultipart(new Uint8Array(init.body as ArrayBuffer), contentType)
    expect(parsed.fields.model).toEqual(['murmur-transcribe'])
    expect(parsed.fields.language).toEqual(['en'])
    expect(parsed.fields.prompt).toEqual(['Wispr Flow, naïve café — “quotes”'])
    expect(parsed.fields['timestamp_granularities[]']).toEqual(['word', 'segment'])
    expect(parsed.files).toHaveLength(1)
    expect(parsed.files[0]).toMatchObject({ name: 'file', filename: 'audio.wav', type: 'audio/wav' })
    expect(parsed.files[0].data.length).toBe(wav.length)
    expect(Array.from(parsed.files[0].data.subarray(0, 12))).toEqual(Array.from(wav.subarray(0, 12)))
    expect(parsed.files[0].data.every((b, i) => b === wav[i])).toBe(true)
  })

  it('rejects malformed multipart bodies', () => {
    expect(() => parseMultipart(new Uint8Array([1, 2, 3]), 'multipart/form-data; boundary=abc')).toThrow(/boundary/i)
    expect(() => parseMultipart(new Uint8Array([1, 2, 3]), 'text/plain')).toThrow(/multipart/i)
    const unterminated = new TextEncoder().encode('--abc\r\ncontent-disposition: form-data; name="x"\r\n\r\nvalue')
    expect(() => parseMultipart(unterminated, 'multipart/form-data; boundary=abc')).toThrow(/closing boundary/i)
  })

  it('measures WAV clips and estimates anything else', () => {
    const info = wavInfo(makeWav(12.25))
    expect(info).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16 })
    expect(info!.durationSec).toBeCloseTo(12.25, 3)
    expect(wavInfo(makeWav(2, 44_100, 2, 16))!.durationSec).toBeCloseTo(2, 3)
    expect(wavInfo(new TextEncoder().encode('not audio at all, just some text bytes to be sure'))).toBeNull()
    expect(clipSeconds(new Uint8Array(32_000 * 3))).toBe(3)
    // A streaming encoder that left the data size blank is measured from what arrived.
    const blank = makeWav(4)
    new DataView(blank.buffer).setUint32(40, 0xffffffff, true)
    expect(wavInfo(blank)!.durationSec).toBeCloseTo(4, 3)
  })

  it('treats a bearer token Convex cannot parse as "not signed in", never as a crash', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await subjectOf({ getUserIdentity: async () => ({ subject: 'user_ada' }) })).toBe('user_ada')
    expect(await subjectOf({ getUserIdentity: async () => null })).toBeNull()
    expect(
      await subjectOf({
        getUserIdentity: async () => {
          throw new Error('Could not parse JWT payload')
        }
      })
    ).toBeNull()
    expect(warn).toHaveBeenCalledWith('[gateway] rejected bearer token:', 'Could not parse JWT payload')
    warn.mockRestore()
  })

  it('maps upstream failures without leaking credentials and counts tokens', () => {
    expect(describeUpstreamFailure(401, '{"error":{"message":"bad key sk-live-123"}}')).toMatchObject({
      status: 502,
      code: 'upstream_auth'
    })
    expect(describeUpstreamFailure(401, '').message).not.toMatch(/sk-live/)
    expect(describeUpstreamFailure(429, 'slow down')).toMatchObject({ status: 503, code: 'upstream_busy' })
    expect(describeUpstreamFailure(400, '{"error":{"message":"timestamp_granularities not supported"}}')).toEqual({
      status: 400,
      code: 'bad_request',
      message: 'timestamp_granularities not supported'
    })
    expect(describeUpstreamFailure(500, 'boom')).toMatchObject({ status: 502, code: 'upstream_error', message: 'boom' })
    expect(tokensUsed({ total_tokens: 42 }, 1000, 1000)).toBe(42)
    expect(tokensUsed({ prompt_tokens: 10, completion_tokens: 5 }, 0, 0)).toBe(15)
    expect(tokensUsed(undefined, 400, 200)).toBe(150)
    expect(usagePeriod(Date.UTC(2026, 8, 7, 23, 59))).toBe('2026-09')
    expect(usagePeriod(Date.UTC(2026, 11, 31, 23, 59))).toBe('2026-12')
  })
})

describe('managed inference gateway', () => {
  beforeEach(() => stubEnv({ ...STT_ENV, ...LLM_ENV }))

  it('requires a signed-in account on every route', async () => {
    const t = setup()
    expect((await t.fetch('/v1/models')).status).toBe(401)
    const stt = await t.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1)))
    expect(stt.status).toBe(401)
    const llm = await t.fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'murmur-format', messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(llm.status).toBe(401)
    expect((await llm.json()).error.code).toBe('unauthorized')
  })

  it('reports unavailable managed models when the instance has none configured', async () => {
    vi.unstubAllEnvs()
    const t = setup()
    const asAda = t.withIdentity(ada)
    const res = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1)))
    expect(res.status).toBe(503)
    expect((await res.json()).error.code).toBe('not_configured')
    expect((await (await asAda.fetch('/v1/models')).json()).data).toEqual([])
    const status = await asAda.query(api.inference.status, {})
    expect(status.available).toBe(false)
    expect(status.models).toEqual({ stt: null, llm: null })
    expect(status.plan).toBe('free')
  })

  it('lists the managed models and the trial (Pro) allowance for a fresh account', async () => {
    const t = setup()
    const asAda = t.withIdentity(ada)
    const models = await (await asAda.fetch('/v1/models')).json()
    expect(models.data.map((m: { id: string }) => m.id)).toEqual(['murmur-transcribe', 'murmur-format'])
    const before = Date.now()
    await asAda.mutation(api.users.ensure, {})
    const status = await asAda.query(api.inference.status, {})
    expect(status).toMatchObject({
      available: true,
      models: { stt: 'murmur-transcribe', llm: 'murmur-format' },
      plan: 'pro',
      planState: 'trial',
      limits: {
        sttSecondsPerMonth: PLANS.pro.sttSecondsPerMonth,
        llmTokensPerMonth: PLANS.pro.llmTokensPerMonth,
        requestsPerMinute: PLANS.pro.requestsPerMinute,
        maxClipSeconds: MAX_CLIP_SECONDS
      },
      usage: { period: '', sttSeconds: 0, sttRequests: 0, llmTokens: 0, llmRequests: 0 },
      formattingPaused: false,
      upgradeUrl: null,
      accountUrl: null,
      window: null,
      meters: [],
      resets: null
    })
    expect(status.trialEndsAt).toBeGreaterThanOrEqual(before + TRIAL_MS)
    // Without `day` nothing windowed is computed; the free-tier meters come with it (see entitlements.test.ts).
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const free = await asAda.query(api.inference.status, {})
    expect(free.limits).toEqual({
      sttSecondsPerMonth: PLANS.free.sttSecondsPerMonth,
      llmTokensPerMonth: PLANS.free.llmTokensPerMonth,
      requestsPerMinute: PLANS.free.requestsPerMinute,
      maxClipSeconds: PLANS.free.maxClipSeconds
    })
  })

  it('forwards a transcription with the instance credentials and bills the clip length', async () => {
    const calls = stubFetch(() =>
      jsonResponse({ text: 'ask not what your country can do for you', duration: 11, language: 'en' })
    )
    const t = setup()
    const asAda = t.withIdentity(ada)
    const wav = makeWav(11)
    const res = await asAda.fetch(
      '/v1/audio/transcriptions',
      await sttRequest(wav, {
        language: 'en',
        prompt: 'Murmur.',
        response_format: 'verbose_json',
        temperature: '0',
        'timestamp_granularities[]': ['word', 'segment'],
        // Not on the allow list: must never reach the provider.
        user: 'someone-else',
        file_url: 'https://evil.test'
      })
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ text: 'ask not what your country can do for you' })

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://stt.example.test/v1/audio/transcriptions')
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer sk-stt-secret')
    const form = calls[0].init.body as FormData
    expect(form.get('model')).toBe('whisper-large-v3-turbo')
    expect(form.get('language')).toBe('en')
    expect(form.get('prompt')).toBe('Murmur.')
    expect(form.get('response_format')).toBe('verbose_json')
    expect(form.getAll('timestamp_granularities[]')).toEqual(['word', 'segment'])
    expect(form.get('user')).toBeNull()
    expect(form.get('file_url')).toBeNull()
    const file = form.get('file') as File
    expect(file.size).toBe(wav.length)
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(wav)

    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.period).toBe(usagePeriod(Date.now()))
    expect(status.usage.sttRequests).toBe(1)
    expect(status.usage.sttSeconds).toBeCloseTo(11, 2)
    expect(status.usage.llmRequests).toBe(0)
    // Another account is untouched.
    expect((await t.withIdentity(bob).query(api.inference.status, {})).usage.sttRequests).toBe(0)
  })

  it('accepts a raw audio body with query parameters', async () => {
    const calls = stubFetch(() => jsonResponse({ text: 'hello', duration: 2 }))
    const t = setup()
    const wav = makeWav(2)
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions?model=murmur-transcribe&language=de', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: wav as BodyInit
    })
    expect(res.status).toBe(200)
    const form = calls[0].init.body as FormData
    expect(form.get('language')).toBe('de')
    expect((form.get('file') as File).size).toBe(wav.length)
  })

  it('sends a gpt-transcribe upstream the language as the list field it takes', async () => {
    const calls = stubFetch(() => jsonResponse({ text: 'hallo', languages: [{ code: 'de' }] }))
    stubEnv({ ...STT_ENV, MURMUR_INFERENCE_STT_MODEL: 'gpt-transcribe' })
    const t = setup()
    const res = await t
      .withIdentity(ada)
      .fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { language: 'de', prompt: 'Murmur.' }))
    expect(res.status).toBe(200)
    // The apps keep sending `language`; OpenAI's guide says gpt-transcribe takes `languages` in
    // its place and must not get both.
    const form = calls[0].init.body as FormData
    expect(form.get('model')).toBe('gpt-transcribe')
    expect(form.getAll('languages[]')).toEqual(['de'])
    expect(form.get('language')).toBeNull()
    expect(form.get('prompt')).toBe('Murmur.')
    // The response is passed through as the provider sent it, detected languages included.
    expect(await res.json()).toEqual({ text: 'hallo', languages: [{ code: 'de' }] })
  })

  it('names the available model when the client asks for another one', async () => {
    const calls = stubFetch(() => jsonResponse({}))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), {}, 'whisper-1'))
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('model_not_found')
    // The apps pick the hint up with /available models?:\s*(...)/i and offer it in the UI.
    expect(body.error.message).toMatch(/Available models: murmur-transcribe$/)
    expect(calls).toHaveLength(0)
    const chat = await t.withIdentity(ada).fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }] })
    })
    expect(chat.status).toBe(404)
    expect((await chat.json()).error.message).toMatch(/Available models: murmur-format$/)
  })

  it('rejects bad speech requests before touching the provider', async () => {
    const calls = stubFetch(() => jsonResponse({}))
    const t = setup()
    const asAda = t.withIdentity(ada)
    const noFile = new FormData()
    noFile.append('model', 'murmur-transcribe')
    const req = new Request('https://client.test/', { method: 'POST', body: noFile })
    const missing = await asAda.fetch('/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': req.headers.get('content-type')! },
      body: await req.arrayBuffer()
    })
    expect(missing.status).toBe(400)
    const wrongType = await asAda.fetch('/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
    expect(wrongType.status).toBe(400)
    const tooLong = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(MAX_CLIP_SECONDS + 5)))
    expect(tooLong.status).toBe(413)
    expect((await tooLong.json()).error.code).toBe('clip_too_long')
    expect(calls).toHaveLength(0)
  })

  it('stops at the monthly allowance and the request rate of the plan', async () => {
    const calls = stubFetch(() => jsonResponse({ text: 'ok', duration: 60 }))
    const t = setup()
    const asAda = t.withIdentity(ada)
    const user = await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const period = usagePeriod(Date.now())
    // Nearly out of minutes: the next 60 s clip does not fit.
    await t.run(async (ctx) => {
      await ctx.db.insert('inferenceUsage', {
        userId: user.id,
        period,
        sttSeconds: PLANS.free.sttSecondsPerMonth! - 30,
        sttRequests: 100,
        llmTokens: PLANS.free.llmTokensPerMonth!,
        llmRequests: 5,
        updatedAt: Date.now()
      })
    })
    const quota = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(60)))
    expect(quota.status).toBe(429)
    expect((await quota.json()).error).toMatchObject({ code: 'quota_exceeded' })
    const llmQuota = await asAda.fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'murmur-format', messages: [{ role: 'user', content: 'x' }] })
    })
    expect(llmQuota.status).toBe(429)
    expect((await llmQuota.json()).error.code).toBe('quota_exceeded')
    expect(calls).toHaveLength(0)

    // A short clip still fits; a burst beyond the per-minute rate is refused with Retry-After.
    await t.run(async (ctx) => {
      const usage = await ctx.db
        .query('inferenceUsage')
        .withIndex('by_user_and_period', (q) => q.eq('userId', user.id).eq('period', period))
        .unique()
      await ctx.db.patch('inferenceUsage', usage!._id, {
        sttSeconds: 0,
        windowStart: Date.now(),
        windowCount: PLANS.free.requestsPerMinute
      })
    })
    const limited = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(5)))
    expect(limited.status).toBe(429)
    expect((await limited.json()).error.code).toBe('rate_limited')
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(calls).toHaveLength(0)

    // A pro account has a larger allowance and is not throttled at the free rate.
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'pro' })
    expect((await asAda.query(api.users.me, {}))).toMatchObject({ plan: 'pro', planState: 'pro' })
    const pro = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(5)))
    expect(pro.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect((await asAda.query(api.inference.status, {})).limits.sttSecondsPerMonth).toBe(PLANS.pro.sttSecondsPerMonth)
  })

  it('translates provider failures and never bills them', async () => {
    let upstream: Response = jsonResponse({ error: { message: 'timestamp_granularities is not supported' } }, 400)
    const calls = stubFetch(() => upstream)
    const t = setup()
    const asAda = t.withIdentity(ada)
    const bad = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(3)))
    expect(bad.status).toBe(400)
    expect((await bad.json()).error.message).toMatch(/timestamp_granularities/)
    // A real 4xx is the provider's answer: passed through once, never retried.
    expect(calls).toHaveLength(1)

    upstream = new Response('Invalid API key sk-stt-secret', { status: 401 })
    const auth = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(3)))
    expect(auth.status).toBe(502)
    const authBody = await auth.json()
    expect(authBody.error.code).toBe('upstream_auth')
    expect(JSON.stringify(authBody)).not.toMatch(/sk-stt-secret/)

    upstream = new Response('rate limited', { status: 429 })
    expect((await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(3)))).status).toBe(503)

    // A provider that cannot be reached at all is "unavailable", the calm notice, not a bare 502.
    const unreachable = vi.fn(async () => Promise.reject(new TypeError('fetch failed')))
    vi.stubGlobal('fetch', unreachable)
    const down = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(3)))
    expect(down.status).toBe(503)
    expect((await down.json()).error).toMatchObject({
      code: 'provider_unavailable',
      service: 'speech',
      reason: 'unreachable'
    })
    // A connection that failed outright is the one case worth a second try.
    expect(unreachable).toHaveBeenCalledTimes(2)

    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.sttRequests).toBe(0)
    expect(status.usage.sttSeconds).toBe(0)
  })

  it('forwards chat completions with only the allowed parameters and bills tokens', async () => {
    const calls = stubFetch(() =>
      jsonResponse({
        id: 'chatcmpl-1',
        model: 'openai/gpt-oss-20b',
        choices: [{ message: { role: 'assistant', content: 'Hello there.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 }
      })
    )
    const t = setup()
    const asAda = t.withIdentity(ada)
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const res = await asAda.fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'murmur-format',
        messages: [{ role: 'user', content: 'hello there' }],
        temperature: 0,
        max_tokens: 99_999,
        stream: true,
        n: 5,
        tools: [{ type: 'function' }],
        user: 'spoofed'
      })
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.choices[0].message.content).toBe('Hello there.')
    expect(body.model).toBe('murmur-format')

    expect(calls[0].url).toBe('https://llm.example.test/v1/chat/completions')
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer sk-llm-secret')
    const sent = JSON.parse(calls[0].init.body as string)
    expect(sent).toEqual({
      model: 'openai/gpt-oss-20b',
      stream: false,
      messages: [{ role: 'user', content: 'hello there' }],
      temperature: 0,
      max_tokens: 4096
    })

    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.llmRequests).toBe(1)
    expect(status.usage.llmTokens).toBe(34)

    // Pro accounts are routed to the better model when the instance has one.
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'pro' })
    await asAda.fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'murmur-format', messages: [{ role: 'user', content: 'again' }] })
    })
    expect(JSON.parse(calls[1].init.body as string).model).toBe('openai/gpt-oss-120b')
  })

  it('rejects malformed chat requests', async () => {
    const calls = stubFetch(() => jsonResponse({}))
    const t = setup()
    const asAda = t.withIdentity(ada)
    const headers = { 'content-type': 'application/json' }
    expect((await asAda.fetch('/v1/chat/completions', { method: 'POST', headers, body: 'nope' })).status).toBe(400)
    expect(
      (
        await asAda.fetch('/v1/chat/completions', {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'murmur-format', messages: [] })
        })
      ).status
    ).toBe(400)
    expect(calls).toHaveLength(0)
  })

  it('deletes usage with the rest of the account data', async () => {
    stubFetch(() => jsonResponse({ text: 'ok', duration: 1 }))
    const t = setup()
    const asAda = t.withIdentity(ada)
    expect((await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1)))).status).toBe(200)
    await t.run(async (ctx) => {
      expect(await ctx.db.query('inferenceUsage').collect()).toHaveLength(1)
    })
    await asAda.mutation(api.users.deleteMyData, {})
    await t.run(async (ctx) => {
      expect(await ctx.db.query('inferenceUsage').collect()).toHaveLength(0)
    })
  })
})

describe('speed modes on /v1/audio/transcriptions', () => {
  const NORMAL = 'whisper-large-v3-turbo'
  const PRO = 'whisper-large-v3-pro'
  /** The models the provider was asked for, in order, plus whether the `speed` field leaked. */
  const sent = (calls: Array<{ init: RequestInit }>): Array<{ model: string | null; speed: string | null }> =>
    calls.map((c) => {
      const form = c.init.body as FormData
      return { model: form.get('model') as string | null, speed: form.get('speed') as string | null }
    })
  const modelNotFound = (model: string): Response =>
    jsonResponse(
      {
        error: {
          message: `The model \`${model}\` does not exist or you do not have access to it.`,
          type: 'invalid_request_error',
          param: null,
          code: 'model_not_found'
        }
      },
      404
    )

  it('a client that sends no speed (every client before speed modes) gets the normal model, unchanged', async () => {
    stubEnv({ ...STT_ENV, ...FAST_ENV })
    const calls = stubFetch(() => jsonResponse({ text: 'as before', duration: 2 }))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(2), { language: 'en' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ text: 'as before', duration: 2 })
    expect(sent(calls)).toEqual([{ model: NORMAL, speed: null }])
    expect(res.headers.get(SPEED_HEADER)).toBe('normal')
    expect(res.headers.get(SPEED_FALLBACK_HEADER)).toBeNull()
  })

  it('normal asks for the tier model as before, on every tier; the speed field never reaches the provider', async () => {
    stubEnv({ ...STT_ENV, ...FAST_ENV, MURMUR_INFERENCE_STT_PRO_MODEL: PRO })
    const calls = stubFetch(() => jsonResponse({ text: 'ok' }))
    const t = setup()
    const asAda = t.withIdentity(ada)
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const free = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'normal' }))
    expect(free.status).toBe(200)
    expect(free.headers.get(SPEED_HEADER)).toBe('normal')
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'pro' })
    const pro = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'normal' }))
    expect(pro.status).toBe(200)
    expect(sent(calls)).toEqual([
      { model: NORMAL, speed: null },
      { model: PRO, speed: null }
    ])
  })

  it('fast uses the fast model when the instance has one, whatever the tier, and says so', async () => {
    stubEnv({ ...STT_ENV, ...FAST_ENV, MURMUR_INFERENCE_STT_PRO_MODEL: PRO })
    const calls = stubFetch(() => jsonResponse({ text: 'quick', duration: 3 }))
    const t = setup()
    const asAda = t.withIdentity(ada)
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const free = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(3), { speed: 'fast', language: 'en' }))
    expect(free.status).toBe(200)
    expect(await free.json()).toEqual({ text: 'quick', duration: 3 })
    expect(free.headers.get(SPEED_HEADER)).toBe('fast')
    expect(free.headers.get(SPEED_FALLBACK_HEADER)).toBeNull()
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'pro' })
    const pro = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(3), { speed: 'fast' }))
    expect(pro.headers.get(SPEED_HEADER)).toBe('fast')
    expect(sent(calls)).toEqual([
      { model: FAST_MODEL, speed: null },
      { model: FAST_MODEL, speed: null }
    ])
    // The other passthrough fields travel as before.
    expect((calls[0].init.body as FormData).get('language')).toBe('en')
    // Metering is unchanged: two speech requests, the clip lengths, no matter the speed.
    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.sttRequests).toBe(2)
    expect(status.usage.sttSeconds).toBeCloseTo(6, 2)
  })

  it('fast on an instance without a fast model runs the normal model and reports the fallback', async () => {
    stubEnv({ ...STT_ENV, MURMUR_INFERENCE_STT_PRO_MODEL: PRO })
    const calls = stubFetch(() => jsonResponse({ text: 'steady' }))
    const t = setup()
    const asAda = t.withIdentity(ada)
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const free = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))
    expect(free.status).toBe(200)
    expect(await free.json()).toEqual({ text: 'steady' })
    expect(free.headers.get(SPEED_HEADER)).toBe('normal')
    expect(free.headers.get(SPEED_FALLBACK_HEADER)).toBe('not_configured')
    // Within the tier: a Pro account falls back to its Pro model.
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'pro' })
    const pro = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))
    expect(pro.headers.get(SPEED_HEADER)).toBe('normal')
    expect(pro.headers.get(SPEED_FALLBACK_HEADER)).toBe('not_configured')
    // One provider call each: nothing to try before the normal model.
    expect(sent(calls)).toEqual([
      { model: NORMAL, speed: null },
      { model: PRO, speed: null }
    ])
    expect((await asAda.query(api.inference.status, {})).usage.sttRequests).toBe(2)
  })

  it('fast that the provider does not know yet is repeated on the normal model, billed once, and reported', async () => {
    stubEnv({ ...STT_ENV, ...FAST_ENV })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const calls = stubFetch((_url, init) => {
      const model = (init.body as FormData).get('model')
      return model === FAST_MODEL ? modelNotFound(FAST_MODEL) : jsonResponse({ text: 'from the normal model', duration: 4 })
    })
    const t = setup()
    const asAda = t.withIdentity(ada)
    const wav = makeWav(4)
    const res = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(wav, { speed: 'fast', prompt: 'Murmur.' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ text: 'from the normal model', duration: 4 })
    expect(res.headers.get(SPEED_HEADER)).toBe('normal')
    expect(res.headers.get(SPEED_FALLBACK_HEADER)).toBe('model_not_found')
    expect(sent(calls)).toEqual([
      { model: FAST_MODEL, speed: null },
      { model: NORMAL, speed: null }
    ])
    // The second request carries the same clip and fields.
    for (const call of calls) {
      const form = call.init.body as FormData
      expect((form.get('file') as File).size).toBe(wav.length)
      expect(form.get('prompt')).toBe('Murmur.')
    }
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/fast model "whisper-large-v3-fast" rejected by the provider \(HTTP 404\)/))
    warn.mockRestore()
    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.sttRequests).toBe(1)
    expect(status.usage.sttSeconds).toBeCloseTo(4, 2)

    // A 400 with the provider's model_not_found code is the same story.
    const second = stubFetch((_url, init) =>
      (init.body as FormData).get('model') === FAST_MODEL
        ? jsonResponse({ error: { message: 'Unknown model', code: 'model_not_found' } }, 400)
        : jsonResponse({ text: 'again' })
    )
    const again = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))
    expect(again.status).toBe(200)
    expect(again.headers.get(SPEED_FALLBACK_HEADER)).toBe('model_not_found')
    expect(sent(second).map((c) => c.model)).toEqual([FAST_MODEL, NORMAL])
  })

  it('a failure about the request is reported as it is; a busy or failing fast model fails over to the normal model', async () => {
    stubEnv({ ...STT_ENV, ...FAST_ENV })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let upstream: Response = jsonResponse({ error: { message: 'timestamp_granularities is not supported for this model' } }, 400)
    // A fresh copy per call: a request can now reach the provider twice (fast, then normal).
    const calls = stubFetch(() => upstream.clone())
    const t = setup()
    const asAda = t.withIdentity(ada)
    // A parameter the fast model rejects: passed through, so the client can adapt as it does today.
    const param = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))
    expect(param.status).toBe(400)
    expect((await param.json()).error).toMatchObject({ code: 'bad_request', message: /timestamp_granularities/ })
    upstream = new Response('Invalid API key', { status: 401 })
    expect((await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))).status).toBe(502)
    // A bad request and bad credentials: one provider call each, the normal model was never tried.
    expect(sent(calls)).toEqual(Array(2).fill({ model: FAST_MODEL, speed: null }))
    // A rate limit or a failing provider is what the normal model is there for (Oct 24 2026: a
    // pool in its rate-limit cooldown answered in ~130 ms and the backup was never asked); when
    // it fails too, the fast model's error is the answer.
    upstream = new Response('slow down', { status: 429 })
    expect((await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))).status).toBe(503)
    resetModelHealth() // each case below starts with the fast model not yet marked down
    upstream = new Response('boom', { status: 500 })
    const down = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))
    expect(down.status).toBe(502)
    expect((await down.json()).error.code).toBe('upstream_error')
    expect(sent(calls).slice(2)).toEqual([
      { model: FAST_MODEL, speed: null },
      { model: NORMAL, speed: null },
      { model: FAST_MODEL, speed: null },
      { model: NORMAL, speed: null }
    ])
    for (const status of [param, down]) expect(status.headers.get(SPEED_HEADER)).toBeNull()
    // The fast model failing while the normal one answers: the normal model's text, billed once.
    resetModelHealth()
    const masked = stubFetch((_url, init) =>
      (init.body as FormData).get('model') === FAST_MODEL ? new Response('slow down', { status: 429 }) : jsonResponse({ text: 'from the normal model' })
    )
    const saved = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))
    expect(saved.status).toBe(200)
    expect(await saved.json()).toEqual({ text: 'from the normal model' })
    expect(saved.headers.get(SPEED_HEADER)).toBe('normal')
    expect(JSON.parse(saved.headers.get('x-murmur-trace')!)).toMatchObject({ role: 'normal', ok: true, failover: true })
    expect(sent(masked).map((c) => c.model)).toEqual([FAST_MODEL, NORMAL])
    expect((await asAda.query(api.inference.status, {})).usage.sttRequests).toBe(1)
    vi.restoreAllMocks()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    stubEnv({ ...STT_ENV, ...FAST_ENV })
    // Billed once: the one answer; nothing for the requests the provider never answered.
    expect((await asAda.query(api.inference.status, {})).usage.sttRequests).toBe(1)

    // When the normal model fails too, its error is the answer.
    resetModelHealth()
    const second = stubFetch((_url, init) =>
      (init.body as FormData).get('model') === FAST_MODEL ? modelNotFound(FAST_MODEL) : new Response('boom', { status: 500 })
    )
    const both = await asAda.fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'fast' }))
    expect(both.status).toBe(502)
    expect((await both.json()).error.code).toBe('upstream_error')
    expect(sent(second).map((c) => c.model)).toEqual([FAST_MODEL, NORMAL])
    expect((await asAda.query(api.inference.status, {})).usage.sttRequests).toBe(1)
    vi.restoreAllMocks()
  })

  it('refuses a speed that is not a mode before touching the provider', async () => {
    stubEnv({ ...STT_ENV, ...FAST_ENV })
    const calls = stubFetch(() => jsonResponse({ text: 'x' }))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { speed: 'turbo' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toEqual({
      message: '"speed" must be one of: normal, fast',
      type: 'murmur_gateway_error',
      code: 'bad_request'
    })
    expect(calls).toHaveLength(0)
    expect((await t.withIdentity(ada).query(api.inference.status, {})).usage.sttRequests).toBe(0)
  })

  it('takes the speed as a query parameter on the raw-audio form', async () => {
    stubEnv({ ...STT_ENV, ...FAST_ENV })
    const calls = stubFetch(() => jsonResponse({ text: 'raw' }))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions?model=murmur-transcribe&speed=fast', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: makeWav(1) as BodyInit
    })
    expect(res.status).toBe(200)
    expect(res.headers.get(SPEED_HEADER)).toBe('fast')
    expect(sent(calls)).toEqual([{ model: FAST_MODEL, speed: null }])
  })

  it('inference.status and /v1/models say which speed modes the instance offers', async () => {
    stubEnv({ ...STT_ENV, ...LLM_ENV })
    const t = setup()
    const asAda = t.withIdentity(ada)
    expect((await asAda.query(api.inference.status, {})).speedModes).toEqual(['normal'])
    expect((await (await asAda.fetch('/v1/models')).json()).data[0]).toMatchObject({ id: 'murmur-transcribe', speed_modes: ['normal'] })
    stubEnv(FAST_ENV)
    expect((await asAda.query(api.inference.status, {})).speedModes).toEqual(['normal', 'fast'])
    expect((await (await asAda.fetch('/v1/models')).json()).data[0].speed_modes).toEqual(['normal', 'fast'])
    // Without a speech model there is nothing to be quick or slow about.
    vi.unstubAllEnvs()
    stubEnv(LLM_ENV)
    const none = await asAda.query(api.inference.status, {})
    expect(none.available).toBe(false)
    expect(none.speedModes).toEqual([])
  })
})

describe('POST /v1/format', () => {
  const headers = { 'content-type': 'application/json' }
  const chat = (content: string, finish = 'stop', tokens = 40): Response =>
    jsonResponse({
      choices: [{ message: { role: 'assistant', content }, finish_reason: finish }],
      usage: { prompt_tokens: tokens - 5, completion_tokens: 5, total_tokens: tokens }
    })
  const body = (transcript: string, context: Record<string, unknown> = {}): RequestInit => ({
    method: 'POST',
    headers,
    body: JSON.stringify({ transcript, context: { category: 'chat', tone: 'casual', app: 'Slack', ...context } })
  })

  it('parses and bounds a client body', () => {
    expect(parseFormatRequest('x')).toMatchObject({ ok: false })
    expect(parseFormatRequest({})).toMatchObject({ ok: false, message: '"transcript" must be a string' })
    const parsed = parseFormatRequest({
      transcript: 'hello there',
      context: {
        category: 'bogus',
        tone: 'shouty',
        dictionary: [{ word: 'Wispr Flow', aliases: ['whisper flow', 7] }, 'nope', { word: '' }],
        keepVerbatim: ['my sig', '', 3],
        precedingText: 'I think',
        language: 'de',
        instructions: 'British spelling'
      }
    })
    expect(parsed).toEqual({
      ok: true,
      request: {
        transcript: 'hello there',
        context: {
          category: 'unknown',
          tone: 'neutral',
          app: undefined,
          language: 'de',
          precedingText: 'I think',
          instructions: 'British spelling',
          dictionary: [{ word: 'Wispr Flow', aliases: ['whisper flow'], fuzzy: false }],
          keepVerbatim: ['my sig']
        }
      }
    })
    expect(parseFormatRequest({ transcript: 'x'.repeat(MAX_TRANSCRIPT_CHARS + 1) })).toMatchObject({ ok: false })
  })

  it("passes a profile's layout and grammar through, and drops values it does not know", () => {
    const ctxOf = (context: Record<string, unknown>) => {
      const parsed = parseFormatRequest({ transcript: 'hi', context })
      return parsed.ok ? parsed.request.context : null
    }
    expect(ctxOf({ layout: 'structured', grammar: 'as-spoken' })).toMatchObject({
      layout: 'structured',
      grammar: 'as-spoken'
    })
    const bogus = ctxOf({ layout: 'huge', grammar: 'shakespeare' })
    expect(bogus?.layout).toBeUndefined()
    expect(bogus?.grammar).toBeUndefined()
  })

  it('runs the engine against the instance model and bills the tokens', async () => {
    stubEnv(LLM_ENV)
    const calls = stubFetch(() => chat('The budget is $1,200,000.'))
    const t = setup()
    const asAda = t.withIdentity(ada)
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const res = await asAda.fetch(
      '/v1/format',
      body('um the budget is one million two hundred thousand dollars', {
        dictionary: [{ word: 'Sarah', aliases: [] }],
        language: 'en'
      })
    )
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.text).toBe('The budget is $1,200,000.')
    expect(out.status).toMatchObject({ outcome: 'used', attempts: 1 })
    expect(out.model).toBe('murmur-format')
    expect(out.pressEnter).toBe(false)

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://llm.example.test/v1/chat/completions')
    const sent = JSON.parse(calls[0].init.body as string)
    expect(sent.model).toBe('openai/gpt-oss-20b')
    expect(sent.messages[0].role).toBe('system')
    const user = sent.messages[sent.messages.length - 1]
    expect(user.role).toBe('user')
    expect(user.content).toContain('Destination: a chat message (Slack). Tone: casual.')
    expect(user.content).toContain('Language: English.')
    expect(user.content).toContain('Dictionary: Sarah.')
    expect(user.content).toContain('Transcript:\num the budget is one million two hundred thousand dollars')

    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.llmRequests).toBe(1)
    expect(status.usage.llmTokens).toBe(40)
  })

  it('finishes a short, already clean transcript without the model and bills no tokens', async () => {
    stubEnv(LLM_ENV)
    const calls = stubFetch(() => chat('Sounds good, see you tomorrow.'))
    const t = setup()
    const asAda = t.withIdentity(ada)
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    const res = await asAda.fetch(
      '/v1/format',
      body('sounds good, i will send it to sara tomorrow.', {
        dictionary: [{ word: 'Sarah', aliases: ['sara'] }]
      })
    )
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.text).toBe('Sounds good, I will send it to Sarah tomorrow.')
    expect(out.status).toEqual({ outcome: 'skipped-clean', detail: 'already clean', attempts: 0 })
    expect(out.stages).toEqual(['dictionary', 'capitalize'])
    expect(out.model).toBe('murmur-format')
    expect(calls).toHaveLength(0)
    // Nothing reached the provider, so nothing is recorded: no request, no tokens.
    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.llmRequests).toBe(0)
    expect(status.usage.llmTokens).toBe(0)

    // The same words with one filler, one number or a code destination still reach the model.
    for (const [transcript, context] of [
      ['sounds good, um, i will send it to sara tomorrow.', {}],
      ['sounds good, i will send it to sara at five.', {}],
      ['sounds good, i will send it to sara tomorrow.', { category: 'code', tone: 'neutral' }]
    ] as const) {
      const before = calls.length
      const dirty = await (await asAda.fetch('/v1/format', body(transcript, context))).json()
      expect(dirty.status.attempts, transcript).toBeGreaterThanOrEqual(1)
      expect(calls.length, transcript).toBeGreaterThan(before)
    }
  })

  it('returns apostrophes, typographic quotes and accents exactly as the engine wrote them', async () => {
    stubEnv(LLM_ENV)
    const answer = 'What are you referring to? I don’t recall — I have the worst memory in the world… “Café”.'
    const calls = stubFetch(() => chat(answer))
    const t = setup()
    const asAda = t.withIdentity(ada)

    const clean = "I don't recall, it's fine, we'll see, Bennett's phone."
    const skipped = await (await asAda.fetch('/v1/format', body(clean))).json()
    expect(skipped.status.outcome).toBe('skipped-clean')
    expect(skipped.text).toBe(clean)
    expect(calls).toHaveLength(0)

    const used = await (
      await asAda.fetch(
        '/v1/format',
        body("what are you referring to i don't recall i have the worst memory in the world cafe")
      )
    ).json()
    expect(used.status.outcome).toBe('used')
    expect(used.text).toBe(answer)
    expect(used.modelText).toBe(answer)
  })

  it('sends a transcript the speech model cut at an apostrophe to the model, as it came, on captured bytes', async () => {
    // A real speech model's verbose_json and formatting model's completion (text-engine live fixtures).
    // The speech model dropped the "t" of "don't"; the gateway never patches a model's text itself,
    // so the cut word is what keeps the transcript from the clean skip and sends it to the model.
    const live = (name: string): Record<string, unknown> =>
      JSON.parse(readFileSync(resolve(__dirname, '../../text-engine/tests/fixtures/live', name), 'utf8'))
    const shownTo = (call: { init: RequestInit }): string => {
      const prompt = JSON.parse(call.init.body as string).messages.at(-1).content as string
      return prompt.slice(prompt.lastIndexOf('Transcript:\n') + 'Transcript:\n'.length)
    }
    stubEnv(LLM_ENV)
    const short = live('transcribe-1.verbose.dont-think-so.json').text as string
    expect(short).toBe("I don' think so. It's not what we need.")
    // What a formatting model that read the whole sentence answers; the long clip has its real answer.
    const answers: Record<string, string> = {
      [short]: "I don't think so. It's not what we need.",
      [short.replace(/'/g, '’')]: 'I don’t think so. It’s not what we need.'
    }
    const completion = live('complete.what-are-you-referring-to.json')
    const calls = stubFetch((_url, init) => {
      const shown = shownTo({ init })
      return shown in answers ? chat(answers[shown]) : jsonResponse(completion)
    })
    const t = setup()
    const asAda = t.withIdentity(ada)

    for (const [transcript, want] of Object.entries(answers)) {
      const before = calls.length
      const used = await (await asAda.fetch('/v1/format', body(transcript))).json()
      expect(calls).toHaveLength(before + 1)
      expect(shownTo(calls[before])).toBe(transcript)
      expect(used.status).toMatchObject({ outcome: 'used', attempts: 1 })
      expect(used.text).toBe(want)
      expect(used.stages).toEqual(['llm'])
    }

    const long = live('transcribe-1.verbose.what-are-you-referring-to.json').text as string
    const used = await (await asAda.fetch('/v1/format', body(long))).json()
    expect(calls).toHaveLength(3)
    expect(shownTo(calls[2])).toBe("What are you referring to? I don' recall. I have the worst memory in the world.")
    expect(used.status).toMatchObject({ outcome: 'used', attempts: 1 })
    expect(used.text).toBe("What are you referring to? I don't recall. I have the worst memory in the world.")

    // The same short sentence with its "t", as the plain json of the same audio returns it, is clean.
    const whole = live('transcribe-1.json.dont-think-so.json').text as string
    const skipped = await (await asAda.fetch('/v1/format', body(whole))).json()
    expect(skipped.status.outcome).toBe('skipped-clean')
    expect(skipped.text).toBe(whole)
    expect(calls).toHaveLength(3)
  })

  it('retries once in strict mode when the verifier rejects, and falls back when it fails again', async () => {
    stubEnv(LLM_ENV)
    let n = 0
    const calls = stubFetch(() => chat(n++ === 0 ? 'The code is 7.' : 'The code is 0007.'))
    const t = setup()
    const asAda = t.withIdentity(ada)
    const good = await (await asAda.fetch('/v1/format', body('the code is zero zero zero seven'))).json()
    expect(good.text).toBe('The code is 0007.')
    expect(good.status).toMatchObject({ outcome: 'used', attempts: 2 })
    expect(good.status.retriedAfter).toMatch(/^numbers-changed/)
    expect(calls).toHaveLength(2)
    expect(JSON.parse(calls[1].init.body as string).messages.at(-1).content).toContain('Strict:')
    // One format request is one request for quota purposes, whatever the retries cost in tokens.
    let status = await asAda.query(api.inference.status, {})
    expect(status.usage.llmRequests).toBe(1)
    expect(status.usage.llmTokens).toBe(80)

    stubFetch(() => chat('The code is 7.'))
    const bad = await (await asAda.fetch('/v1/format', body('um the code is zero zero zero seven'))).json()
    expect(bad.status).toMatchObject({ outcome: 'rejected', attempts: 2 })
    expect(bad.text).toBe('The code is zero zero zero seven')
    expect(bad.modelText).toBe('The code is 7.')
    status = await asAda.query(api.inference.status, {})
    expect(status.usage.llmRequests).toBe(2)
  })

  it('reports an unreachable or failing upstream as a failed format, never a 5xx', async () => {
    stubEnv(LLM_ENV)
    stubFetch(() => jsonResponse({ error: { message: 'nope' } }, 500))
    const t = setup()
    const asAda = t.withIdentity(ada)
    const res = await asAda.fetch('/v1/format', body('hello there everyone'))
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.status.outcome).toBe('failed')
    expect(out.text).toBe('Hello there everyone')
    // Nothing was billed for a request the provider never answered: no tokens, and not a request.
    const usage = (await asAda.query(api.inference.status, {})).usage
    expect(usage.llmRequests).toBe(0)
    expect(usage.llmTokens).toBe(0)
  })

  it('enforces sign-in, configuration, the body shape and the quota', async () => {
    const t = setup()
    expect((await t.fetch('/v1/format', body('hello'))).status).toBe(401)
    const asAda = t.withIdentity(ada)
    expect((await asAda.fetch('/v1/format', body('hello'))).status).toBe(503)
    await t.mutation(internal.users.setPlan, { clerkId: 'user_ada', plan: 'free' })
    stubEnv(LLM_ENV)
    stubFetch(() => chat('Hello.'))
    expect((await asAda.fetch('/v1/format', { method: 'POST', headers, body: 'nope' })).status).toBe(400)
    expect((await asAda.fetch('/v1/format', { method: 'POST', headers, body: JSON.stringify({ context: {} }) })).status).toBe(400)
    expect((await asAda.fetch('/v1/format', body('hello there everyone'))).status).toBe(200)
    await t.run(async (ctx) => {
      const usage = await ctx.db.query('inferenceUsage').first()
      await ctx.db.patch('inferenceUsage', usage!._id, { llmTokens: PLANS.free.llmTokensPerMonth! })
    })
    const quota = await asAda.fetch('/v1/format', body('hello there everyone'))
    expect(quota.status).toBe(429)
    expect((await quota.json()).error.code).toBe('quota_exceeded')
  })
})

describe('POST /v1/layout', () => {
  const sentence = 'We went over the roadmap for next quarter and what should ship first.'
  const long = Array.from({ length: 16 }, () => sentence).join(' ')
  const post = (text: string, category = 'document'): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, category })
  })
  const chat = (content: string): Response =>
    jsonResponse({
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 }
    })

  it('lays out a long document dictation from the model plan, words unchanged, and bills the tokens', async () => {
    stubEnv(LLM_ENV)
    const calls = stubFetch(() => chat('{"paragraphs":[6,11],"lists":[]}'))
    const t = setup()
    const asAda = t.withIdentity(ada)
    const res = await asAda.fetch('/v1/layout', post(long))
    expect(res.status).toBe(200)
    const out = await res.json()
    expect(out.outcome).toBe('used')
    expect(out.text.split('\n\n')).toHaveLength(3)
    expect(out.text.replace(/\s+/g, ' ')).toBe(long)
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].init.body as string).messages[1].content).toContain('[16] ')
    const status = await asAda.query(api.inference.status, {})
    expect(status.usage.llmTokens).toBe(320)
  })

  it('leaves chat, short text and a failing model alone, without an error', async () => {
    stubEnv(LLM_ENV)
    const calls = stubFetch(() => jsonResponse({ error: { message: 'down' } }, 500))
    const t = setup()
    const asAda = t.withIdentity(ada)
    const chatOut = await (await asAda.fetch('/v1/layout', post(long, 'chat'))).json()
    expect(chatOut).toMatchObject({ outcome: 'skipped', text: long })
    const short = await (await asAda.fetch('/v1/layout', post('Short one.'))).json()
    expect(short).toMatchObject({ outcome: 'skipped', text: 'Short one.' })
    expect(calls).toHaveLength(0)
    const failed = await (await asAda.fetch('/v1/layout', post(long))).json()
    expect(failed).toMatchObject({ outcome: 'failed', text: long })
  })

  it('refuses a request that is not one, and the signed out', async () => {
    stubEnv(LLM_ENV)
    const t = setup()
    expect((await t.fetch('/v1/layout', post(long))).status).toBe(401)
    const asAda = t.withIdentity(ada)
    expect((await asAda.fetch('/v1/layout', { method: 'POST', body: '{"text":3}' })).status).toBe(400)
  })
})

describe('Ogg Opus clips', () => {
  // Encoded by the desktop app's Opus upload path; ffprobe reads 11.0065 s.
  const ogg = new Uint8Array(readFileSync(new URL('./fixtures/jfk.ogg', import.meta.url)))
  it('measures length from the last granule, not the byte count', () => {
    expect(oggOpusSeconds(ogg)).toBeCloseTo(11.0, 1)
    expect(clipSeconds(ogg)).toBeCloseTo(11.0, 1)
    expect(measuredSeconds(ogg)).toBeCloseTo(11.0, 1)
  })
  it('is null for anything that is not Ogg Opus', () => {
    expect(oggOpusSeconds(makeWav(1))).toBeNull()
    expect(oggOpusSeconds(new TextEncoder().encode('OggS but far too short'))).toBeNull()
    expect(measuredSeconds(new Uint8Array(100))).toBeNull()
  })
})
