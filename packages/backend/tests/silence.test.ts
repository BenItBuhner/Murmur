import { afterEach, describe, expect, it, vi } from 'vitest'
import { dropSilentSegments, isSilenceHallucination } from '../../text-engine/src/hallucination'
import { STT_ENV, ada, jsonResponse, makeSpokenWav, makeWav, setup, sttRequest, stubEnv, stubFetch } from './helpers'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('stock phrases said to silence', () => {
  it('knows the phrases, repeated or not, and nothing longer', () => {
    expect(isSilenceHallucination(' Thank you.')).toBe(true)
    expect(isSilenceHallucination('Thank you. Thank you.')).toBe(true)
    expect(isSilenceHallucination('Thanks for watching!')).toBe(true)
    expect(isSilenceHallucination('Thank you for the report.')).toBe(false)
  })

  it('drops a stock-phrase segment the model calls silence, and keeps one it heard', () => {
    expect(
      dropSilentSegments(
        { text: ' Send it. Thank you.', segments: [{ text: ' Send it.', no_speech_prob: 0.01 }, { text: ' Thank you.', no_speech_prob: 0.93 }] },
        6
      )
    ).toEqual({ text: 'Send it.', segments: [{ text: ' Send it.', no_speech_prob: 0.01 }] })
    expect(
      dropSilentSegments({ text: ' Thank you.', segments: [{ text: ' Thank you.', no_speech_prob: 0.02 }] }, 1.4)
    ).toBeNull()
  })

  it('drops the phrase from a clip too short to hold it, even without segments', () => {
    expect(dropSilentSegments({ text: ' Thank you.' }, 0.36)).toEqual({ text: '', segments: undefined })
    expect(dropSilentSegments({ text: ' Thank you.' }, 1.2)).toBeNull()
  })
})

describe('/v1/audio/transcriptions and silence', () => {
  const formats = (calls: Array<{ init: RequestInit }>): Array<string | null> =>
    calls.map((c) => (c.init.body as FormData).get('response_format') as string | null)

  it('asks for the verbose answer, drops the silent phrase, and answers in the plain shape', async () => {
    stubEnv(STT_ENV)
    const calls = stubFetch(() =>
      jsonResponse({
        text: ' Thank you.',
        duration: 2,
        segments: [{ id: 0, text: ' Thank you.', no_speech_prob: 0.93 }]
      })
    )
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(2)))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ text: '', duration: 2 })
    expect(formats(calls)).toEqual(['verbose_json'])
  })

  it('keeps words the model heard', async () => {
    stubEnv(STT_ENV)
    stubFetch(() =>
      jsonResponse({ text: ' Thank you.', duration: 2, segments: [{ text: ' Thank you.', no_speech_prob: 0.01 }] })
    )
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeSpokenWav(2)))
    expect(await res.json()).toEqual({ text: ' Thank you.', duration: 2 })
  })

  it('drops "Thank you." the model said to a silent clip, whatever its no_speech_prob', async () => {
    stubEnv(STT_ENV)
    // Nov 16 2026, production models on 3 s of silence: no_speech_prob 0, one segment to 29.98 s.
    stubFetch(() =>
      jsonResponse({ text: ' Thank you.', duration: 2, segments: [{ text: ' Thank you.', no_speech_prob: 0, end: 29.98 }] })
    )
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(2)))
    expect(await res.json()).toEqual({ text: '', duration: 2 })
  })

  it('asks again in plain JSON when the provider has no verbose answers', async () => {
    stubEnv(STT_ENV)
    let n = 0
    const calls = stubFetch(() =>
      n++ === 0
        ? jsonResponse({ error: { message: 'response_format verbose_json is not supported', code: 'invalid' } }, 400)
        : jsonResponse({ text: 'hello there' })
    )
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(2)))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ text: 'hello there' })
    expect(formats(calls)).toEqual(['verbose_json', 'json'])
  })
})

describe('the prompt read back to a clip without speech (Oct 29 2026)', () => {
  const PROMPT = 'Vocabulary: Murmur, Wispr Flow. Dictation with punctuation.'

  it('drops it from the end of a transcript, segments included', async () => {
    stubEnv(STT_ENV)
    stubFetch(() =>
      jsonResponse({
        text: ' we could get some major, major, major. Dictation with punctuation.',
        duration: 6,
        segments: [
          { text: ' we could get some major, major, major.', no_speech_prob: 0.01 },
          { text: ' Dictation with punctuation.', no_speech_prob: 0 }
        ]
      })
    )
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(6), { prompt: PROMPT }))
    expect(await res.json()).toEqual({ text: 'we could get some major, major, major.', duration: 6 })
  })

  it('answers nothing for a clip that came back as the prompt alone', async () => {
    stubEnv(STT_ENV)
    stubFetch(() => jsonResponse({ text: ' Dictation with punctuation.', duration: 1, segments: [{ text: ' Dictation with punctuation.', no_speech_prob: 0 }] }))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(1), { prompt: PROMPT }))
    expect(await res.json()).toEqual({ text: '', duration: 1 })
  })

  it('keeps the words when no prompt was sent, and keeps what the speaker says', async () => {
    stubEnv(STT_ENV)
    stubFetch(() => jsonResponse({ text: ' Dictation with punctuation.', duration: 2 }))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(2)))
    expect((await res.json()).text).toBe(' Dictation with punctuation.')

    stubFetch(() => jsonResponse({ text: ' We should ship Wispr Flow parity next.', duration: 3 }))
    const res2 = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeWav(3), { prompt: PROMPT }))
    expect((await res2.json()).text).toBe(' We should ship Wispr Flow parity next.')
  })
})

describe('the style hint leaking into real speech (Nov 27 2026)', () => {
  const PROMPT = 'Dictation with punctuation. and more so than ever'
  const LEAK =
    ' ambiguous applications. Dictation with a modern history of the image that made a test of the text. Dictation with a standard text, which is dedicated to the end of the image.'

  it('decodes the clip again without the prompt and keeps that answer', async () => {
    stubEnv(STT_ENV)
    const prompts: Array<string | null> = []
    stubFetch(async (_url, init) => {
      const form = init.body as FormData
      prompts.push((form.get('prompt') as string | null) ?? null)
      return prompts.length === 1
        ? jsonResponse({ text: LEAK, duration: 20, segments: [{ text: ' ambiguous applications.', no_speech_prob: 0 }, { text: ' Dictation with a modern history of the image that made a test of the text.', no_speech_prob: 0 }] })
        : jsonResponse({ text: ' ambiguous applications, such as DaVinci Resolve and Blender.', duration: 20, segments: [{ text: ' ambiguous applications, such as DaVinci Resolve and Blender.', no_speech_prob: 0 }] })
    })
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeSpokenWav(20), { prompt: PROMPT }))
    const body = await res.json()
    expect(prompts).toEqual([PROMPT, null])
    expect(body.text).toContain('DaVinci Resolve')
    expect(body.text).not.toMatch(/Dictation with/)
  })

  it('cuts the leak off when the second answer leaks too', async () => {
    stubEnv(STT_ENV)
    stubFetch(() => jsonResponse({ text: LEAK, duration: 20 }))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeSpokenWav(20), { prompt: PROMPT }))
    expect((await res.json()).text.trim()).toBe('ambiguous applications.')
  })

  it('leaves a clean answer alone with one upstream call', async () => {
    stubEnv(STT_ENV)
    const calls = stubFetch(() => jsonResponse({ text: ' I said dictation with care, really.', duration: 4 }))
    const t = setup()
    const res = await t.withIdentity(ada).fetch('/v1/audio/transcriptions', await sttRequest(makeSpokenWav(4), { prompt: PROMPT }))
    expect((await res.json()).text).toBe(' I said dictation with care, really.')
    expect(calls.filter((c) => c.url.includes('/audio/transcriptions'))).toHaveLength(1)
  })
})
