/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { afterEach, describe, expect, it } from 'vitest'
import { api, internal } from '../convex/_generated/api'
import type { Id } from '../convex/_generated/dataModel'
import schema from '../convex/schema'

const modules = import.meta.glob('../convex/**/*.ts')

/** A 16 kHz mono 16-bit PCM WAV of `seconds` of silence. */
function silentWav(seconds: number): ArrayBuffer {
  const rate = 16_000
  const n = rate * seconds
  const buf = new ArrayBuffer(44 + n * 2)
  const v = new DataView(buf)
  const ascii = (o: number, s: string): void => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  ascii(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); ascii(8, 'WAVE')
  ascii(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true)
  ascii(36, 'data'); v.setUint32(40, n * 2, true)
  return buf
}

const piece = '/v1/timeline/audio?device=d1&startedAt=2026-11-15T10:00:00Z&endedAt=2026-11-15T10:00:02Z'

describe('/v1/timeline/audio', () => {
  it('is routed and needs a sign-in', async () => {
    const t = convexTest(schema, modules)
    const res = await t.fetch(piece, { method: 'POST', body: silentWav(1) })
    expect(res.status).toBe(401)
  })

  it('skips silence without transcribing or storing anything', async () => {
    const t = convexTest(schema, modules).withIdentity({ subject: 'user_ana', email: 'ana@acme.com' })
    const res = await t.fetch(piece, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: silentWav(2) })
    expect(res.status).toBe(410)
    expect(await res.json()).toMatchObject({ error: { code: 'bad_request' } })
    const rows = await t.run((ctx) => ctx.db.query('timelineChunks').collect())
    expect(rows).toHaveLength(0)
  })

  afterEach(() => {
    delete process.env.TIMELINE_CONVEX_AUDIO_DELETE
  })

  const DAY = 86_400_000

  /** Inserts a user and `n` timeline rows; `withAudio` rows get a Convex file. */
  async function seed(t: ReturnType<typeof convexTest>, rows: { withAudio: boolean; objectKey?: string }[]) {
    return await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', { clerkId: 'user_ana', createdAt: 1, updatedAt: 1 })
      const out: { id: Id<'timelineChunks'>; audio?: Id<'_storage'> }[] = []
      for (const [i, r] of rows.entries()) {
        const audio = r.withAudio
          ? await ctx.storage.store(new Blob([Uint8Array.from([1, 2, 3, i])], { type: 'audio/wav' }))
          : undefined
        const id = await ctx.db.insert('timelineChunks', {
          userId,
          device: 'd1',
          startedAt: `2026-11-01T00:00:${String(i % 60).padStart(2, '0')}Z#${i}`,
          endedAt: '2026-11-01T00:00:02Z',
          text: 'hello',
          engine: 'server',
          rmsDb: -20,
          speechRatio: 0.5,
          speakers: 0,
          audio,
          objectKey: r.objectKey,
          taken: true
        })
        out.push({ id, audio })
      }
      return out
    })
  }

  const counts = (t: ReturnType<typeof convexTest>) =>
    t.run(async (ctx) => ({
      rows: (await ctx.db.query('timelineChunks').collect()).length,
      files: (await ctx.db.system.query('_storage').collect()).length
    }))

  it('flag off: keeps every Convex file and its row, newer rows still expire', async () => {
    const t = convexTest(schema, modules)
    // 120 audio rows ahead of 3 audio-free rows: the sweep must page past them, not stall.
    const seeded = await seed(t, [
      ...Array.from({ length: 120 }, () => ({ withAudio: true })),
      { withAudio: false, objectKey: 'timeline/user_ana/d1/a.wav' },
      { withAudio: false },
      { withAudio: false }
    ])
    expect(await counts(t)).toEqual({ rows: 123, files: 120 })
    const now = Date.now() + 8 * DAY
    const objectKeys: string[] = []
    let removed = 0
    let kept = 0
    let cursor: string | null = null
    for (let i = 0; i < 10; i++) {
      const r: { removed: number; kept: number; more: boolean; cursor: string | null; objectKeys: string[] } = await t.mutation(internal.timeline.sweepExpired, { now, cursor, schedule: false })
      removed += r.removed
      kept += r.kept
      objectKeys.push(...r.objectKeys)
      if (!r.more) break
      cursor = r.cursor
    }
    expect({ removed, kept, objectKeys }).toEqual({ removed: 3, kept: 120, objectKeys: ['timeline/user_ana/d1/a.wav'] })
    expect(await counts(t)).toEqual({ rows: 120, files: 120 })
    // The scheduled (cron) path also finishes without touching storage.
    await t.mutation(internal.timeline.sweepExpired, { now })
    expect(await counts(t)).toEqual({ rows: 120, files: 120 })
    for (const s of seeded.slice(0, 120)) expect(await t.run((ctx) => ctx.db.system.get(s.audio!))).not.toBeNull()
  })

  it('flag off: ack keeps stale rows that hold Convex audio', async () => {
    const t = convexTest(schema, modules)
    await seed(t, [{ withAudio: true }, { withAudio: false }])
    const asAna = t.withIdentity({ subject: 'user_ana' })
    const realNow = Date.now
    Date.now = () => realNow() + 8 * DAY
    try {
      expect(await asAna.mutation(api.timeline.ack, { ids: [] })).toEqual({ taken: 0, removed: 1 })
    } finally {
      Date.now = realNow
    }
    expect(await counts(t)).toEqual({ rows: 1, files: 1 })
  })

  it('flag off: re-storing a piece does not delete the old Convex file', async () => {
    const t = convexTest(schema, modules)
    const [row] = await seed(t, [{ withAudio: true }])
    const existing = await t.run((ctx) => ctx.db.get('timelineChunks', row.id))
    const { _id, _creationTime, userId, audio, objectKey, taken, refinedText, ...chunk } = existing!
    void _id; void _creationTime; void userId; void audio; void objectKey; void taken; void refinedText
    await t.mutation(internal.timeline.store, {
      clerkId: 'user_ana',
      chunk: { ...chunk, score: 0, tags: [] } as never,
      objectKey: 'timeline/user_ana/d1/x.wav'
    })
    expect(await counts(t)).toEqual({ rows: 1, files: 1 })
  })

  it('flag on: deletes week-old audio even when no desktop has taken it', async () => {
    process.env.TIMELINE_CONVEX_AUDIO_DELETE = 'on'
    const t = convexTest(schema, modules)
    const [row] = await seed(t, [{ withAudio: true }])
    const first = await t.mutation(internal.timeline.sweepExpired, {})
    expect(first).toMatchObject({ removed: 0, kept: 0, more: false, objectKeys: [] })
    const expired = await t.mutation(internal.timeline.sweepExpired, { now: Date.now() + 8 * DAY })
    expect(expired).toMatchObject({ removed: 1, kept: 0, more: false, objectKeys: [] })
    expect(await counts(t)).toEqual({ rows: 0, files: 0 })
    expect(await t.run((ctx) => ctx.db.system.get(row.audio!))).toBeNull()
  })

  it('flag on: ack deletes stale rows with their audio', async () => {
    process.env.TIMELINE_CONVEX_AUDIO_DELETE = 'on'
    const t = convexTest(schema, modules)
    await seed(t, [{ withAudio: true }, { withAudio: false }])
    const realNow = Date.now
    Date.now = () => realNow() + 8 * DAY
    try {
      const r = await t.withIdentity({ subject: 'user_ana' }).mutation(api.timeline.ack, { ids: [] })
      expect(r).toEqual({ taken: 0, removed: 2 })
    } finally {
      Date.now = realNow
    }
    expect(await counts(t)).toEqual({ rows: 0, files: 0 })
  })

  it('wants the piece described', async () => {
    const t = convexTest(schema, modules).withIdentity({ subject: 'user_ana' })
    const res = await t.fetch('/v1/timeline/audio', { method: 'POST', body: silentWav(1) })
    expect(res.status).toBe(400)
  })
})
