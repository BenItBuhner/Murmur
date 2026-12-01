import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { Doc, Id } from './_generated/dataModel'
import { internalAction, internalMutation, internalQuery, type MutationCtx } from './_generated/server'
import { authedMutation, authedQuery } from './lib/functions'

const MAX_TEXT = 4000
/** How long rows and their audio are kept (careful transcripts can be asked for until then). */
export const KEEP_MS = 7 * 86_400_000

type Row = Doc<'timelineChunks'>
const dto = ({ _id, userId: _u, _creationTime: _c, audio, objectKey, taken: _t, ...c }: Row) => ({
  id: _id,
  ...c,
  objectKey: objectKey ?? null,
  hasAudio: !!(audio || objectKey)
})

async function userByClerk(
  ctx: { db: MutationCtx['db'] },
  clerkId: string
): Promise<Doc<'users'> | null> {
  return await ctx.db
    .query('users')
    .withIndex('by_clerkId', (q) => q.eq('clerkId', clerkId))
    .unique()
}

/**
 * Whether expiry may delete a row's legacy Convex `audio` file. Off unless
 * TIMELINE_CONVEX_AUDIO_DELETE=on: the Nov 15-20 wavs are all past the keep window, and nobody has
 * agreed to lose them. While off, rows that still hold Convex audio are kept (row and file) and
 * skipped. `dropStorage` stays the explicit delete, after the copy is verified.
 */
export function convexAudioDeleteOn(): boolean {
  return process.env.TIMELINE_CONVEX_AUDIO_DELETE === 'on'
}

/** Whether expiry has to keep this row because it still holds a Convex file. */
const keepsConvexAudio = (row: Row): boolean => !!row.audio && !convexAudioDeleteOn()

/** Deletes an expired row (and, with the flag on, its Convex file). Returns null when kept. */
async function drop(ctx: MutationCtx, row: Row): Promise<{ objectKey: string | null } | null> {
  if (keepsConvexAudio(row)) return null
  if (row.audio) await ctx.storage.delete(row.audio).catch(() => undefined)
  await ctx.db.delete('timelineChunks', row._id)
  return { objectKey: row.objectKey ?? null }
}

/** Chunks the desktop has not taken yet, oldest first. */
export const pending = authedQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    if (!ctx.user) return []
    const user = ctx.user
    const rows = await ctx.db
      .query('timelineChunks')
      .withIndex('by_user_taken', (q) => q.eq('userId', user._id).eq('taken', false))
      .take(Math.min(Math.max(1, limit ?? 100), 200))
    return rows.map(dto)
  }
})

/** The desktop took these into its timeline. Rows past the keep window go, with their audio. */
export const ack = authedMutation({
  args: { ids: v.array(v.id('timelineChunks')) },
  returns: v.object({ taken: v.number(), removed: v.number() }),
  handler: async (ctx, { ids }) => {
    let taken = 0
    for (const id of ids.slice(0, 200)) {
      const row = await ctx.db.get('timelineChunks', id)
      if (row && row.userId === ctx.user._id) {
        await ctx.db.patch('timelineChunks', id, { taken: true })
        taken++
      }
    }
    const stale = await ctx.db
      .query('timelineChunks')
      .withIndex('by_user', (q) =>
        q.eq('userId', ctx.user._id).lt('_creationTime', Date.now() - KEEP_MS)
      )
      .take(100)
    let removed = 0
    for (const r of stale) if (await drop(ctx, r)) removed++
    return { taken, removed }
  }
})

const chunkArgs = v.object({
  device: v.string(),
  startedAt: v.string(),
  endedAt: v.string(),
  text: v.string(),
  engine: v.string(),
  rmsDb: v.number(),
  speechRatio: v.number(),
  speakers: v.number(),
  score: v.number(),
  tags: v.array(v.string())
})

/** Keeps what /v1/timeline/audio transcribed, and its audio. Idempotent per (device, start). */
export const store = internalMutation({
  args: {
    clerkId: v.string(),
    chunk: chunkArgs,
    /** Legacy only. The inference Worker does not send this; new audio is an R2 key. */
    audio: v.optional(v.id('_storage')),
    objectKey: v.optional(v.string())
  },
  returns: v.object({ replacedObjectKey: v.union(v.string(), v.null()) }),
  handler: async (ctx, { clerkId, chunk, audio, objectKey }) => {
    if (objectKey && !objectKey.startsWith(`timeline/${encodeURIComponent(clerkId)}/`))
      throw new Error('objectKey is not owned by this account')
    const user = await userByClerk(ctx, clerkId)
    if (!user) {
      if (audio) await ctx.storage.delete(audio)
      return { replacedObjectKey: null }
    }
    const row = {
      ...chunk,
      userId: user._id,
      device: chunk.device.slice(0, 120),
      text: chunk.text.slice(0, MAX_TEXT),
      audio,
      objectKey,
      taken: false
    }
    const existing = await ctx.db
      .query('timelineChunks')
      .withIndex('by_user_device_start', (q) =>
        q.eq('userId', user._id).eq('device', row.device).eq('startedAt', row.startedAt)
      )
      .unique()
    if (existing) {
      // A replaced legacy file is only deleted with the flag on; otherwise it is left in storage.
      if (existing.audio && existing.audio !== audio && convexAudioDeleteOn())
        await ctx.storage.delete(existing.audio)
      const replaced = existing.objectKey && existing.objectKey !== objectKey ? existing.objectKey : null
      await ctx.db.patch('timelineChunks', existing._id, row)
      return { replacedObjectKey: replaced }
    }
    await ctx.db.insert('timelineChunks', row)
    return { replacedObjectKey: null }
  }
})

const SWEEP_BATCH = 50

/**
 * Deletes chunks, and their audio, once they are past [KEEP_MS]. `ack` used to be the only sweep,
 * so a desktop that never picked the timeline up left the wavs in file storage forever. One batch
 * per run; a backlog schedules the next batch. The text is the same week-long cache as the audio.
 */
export const sweepExpired = internalMutation({
  args: {
    now: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    /** The Worker pages itself (it needs every page's object keys), so it turns this off. */
    schedule: v.optional(v.boolean())
  },
  returns: v.object({
    removed: v.number(),
    /** Expired rows left in place because they still hold Convex audio and the flag is off. */
    kept: v.number(),
    more: v.boolean(),
    /** Where the next page starts; pass it back as `cursor` with the same `now`. */
    cursor: v.union(v.string(), v.null()),
    now: v.number(),
    /** R2 keys the caller (the inference Worker) still has to delete. Convex has no R2 binding. */
    objectKeys: v.array(v.string())
  }),
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now()
    const cutoff = now - KEEP_MS
    // Pages through expired rows only, so kept rows never stall the sweep behind them.
    const page = await ctx.db
      .query('timelineChunks')
      .withIndex('by_creation_time', (q) => q.lt('_creationTime', cutoff))
      .order('asc')
      .paginate({ cursor: args.cursor ?? null, numItems: SWEEP_BATCH })
    let removed = 0
    let kept = 0
    const objectKeys: string[] = []
    for (const row of page.page) {
      const dropped = await drop(ctx, row)
      if (!dropped) {
        kept++
        continue
      }
      if (dropped.objectKey) objectKeys.push(dropped.objectKey)
      removed++
    }
    const more = !page.isDone
    if (more && args.schedule !== false)
      await ctx.scheduler.runAfter(0, internal.timeline.sweepExpired, {
        now,
        cursor: page.continueCursor
      })
    return { removed, kept, more, cursor: more ? page.continueCursor : null, now, objectKeys }
  }
})

/** One chunk of this account, by device and start, with the text just before it (for context). */
export const forRefine = internalQuery({
  args: { clerkId: v.string(), device: v.string(), startedAt: v.string() },
  handler: async (ctx, { clerkId, device, startedAt }) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_clerkId', (q) => q.eq('clerkId', clerkId))
      .unique()
    if (!user) return null
    const row = await ctx.db
      .query('timelineChunks')
      .withIndex('by_user_device_start', (q) =>
        q.eq('userId', user._id).eq('device', device).eq('startedAt', startedAt)
      )
      .unique()
    if (!row) return null
    const before = await ctx.db
      .query('timelineChunks')
      .withIndex('by_user_device_start', (q) =>
        q.eq('userId', user._id).eq('device', device).lt('startedAt', startedAt)
      )
      .order('desc')
      .first()
    return {
      id: row._id as Id<'timelineChunks'>,
      audio: row.audio ?? null,
      objectKey: row.objectKey ?? null,
      text: row.text,
      refinedText: row.refinedText ?? null,
      before: before ? (before.refinedText ?? before.text) : ''
    }
  }
})

/**
 * One page of every file in Convex storage, oldest first. The migration script copies these to R2.
 * It does not delete anything.
 */
export const storagePage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()), numItems: v.number() },
  handler: async (ctx, { cursor, numItems }) => {
    const page = await ctx.db.system.query('_storage').paginate({
      cursor,
      numItems: Math.min(Math.max(1, numItems), 50)
    })
    const files: {
      id: Id<'_storage'>
      size: number
      sha256: string
      contentType: string | null
      row: { id: Id<'timelineChunks'>; clerkId: string; device: string; startedAt: string } | null
    }[] = []
    for (const file of page.page) {
      // The object key comes from the row, the way the Worker names it (timelineObjectKey).
      const row = await ctx.db
        .query('timelineChunks')
        .withIndex('by_audio', (q) => q.eq('audio', file._id))
        .first()
      const user = row ? await ctx.db.get('users', row.userId) : null
      files.push({
        id: file._id,
        size: file.size,
        /** Base64, as Convex stores it. */
        sha256: file.sha256,
        contentType: file.contentType ?? null,
        row: row && user ? { id: row._id, clerkId: user.clerkId, device: row.device, startedAt: row.startedAt } : null
      })
    }
    return {
      files,
      continueCursor: page.continueCursor,
      isDone: page.isDone
    }
  }
})

/** A short-lived URL for one stored file. The migration downloads it outside Convex. */
export const storageUrl = internalAction({
  args: { id: v.id('_storage') },
  handler: async (ctx, { id }) => {
    return await ctx.storage.getUrl(id)
  }
})

/**
 * Point timeline rows that still reference this Convex file at the R2 key. The Convex file stays
 * until `dropStorage`, which the script calls only after the R2 object matches size and sha256.
 */
export const linkStorage = internalMutation({
  args: { storageId: v.id('_storage'), objectKey: v.string(), sha256: v.string(), size: v.number() },
  handler: async (ctx, args) => {
    const meta = await ctx.db.system.get(args.storageId)
    if (!meta) return { ok: false as const, reason: 'missing' }
    if (meta.sha256 !== args.sha256 || meta.size !== args.size)
      return { ok: false as const, reason: 'mismatch', sha256: meta.sha256, size: meta.size }
    const rows = await ctx.db
      .query('timelineChunks')
      .withIndex('by_audio', (q) => q.eq('audio', args.storageId))
      .take(20)
    for (const row of rows) await ctx.db.patch('timelineChunks', row._id, { objectKey: args.objectKey })
    return { ok: true as const, rows: rows.length }
  }
})

/** Delete the Convex file after the script has verified the R2 copy. A mismatch leaves it in place. */
export const dropStorage = internalMutation({
  args: { storageId: v.id('_storage'), objectKey: v.string(), sha256: v.string(), size: v.number() },
  handler: async (ctx, args) => {
    const meta = await ctx.db.system.get(args.storageId)
    if (!meta) return { ok: false as const, reason: 'missing' }
    if (meta.sha256 !== args.sha256 || meta.size !== args.size)
      return { ok: false as const, reason: 'mismatch', kept: true }
    const rows = await ctx.db
      .query('timelineChunks')
      .withIndex('by_audio', (q) => q.eq('audio', args.storageId))
      .take(20)
    if (rows.some((row) => row.objectKey !== args.objectKey))
      return { ok: false as const, reason: 'not-linked', kept: true }
    await ctx.storage.delete(args.storageId)
    for (const row of rows) await ctx.db.patch('timelineChunks', row._id, { audio: undefined })
    return { ok: true as const, rows: rows.length }
  }
})

export const saveRefined = internalMutation({
  args: { id: v.id('timelineChunks'), text: v.string() },
  handler: async (ctx, { id, text }) => {
    const row = await ctx.db.get('timelineChunks', id)
    if (row && row.refinedText == null)
      await ctx.db.patch('timelineChunks', id, { refinedText: text.slice(0, MAX_TEXT) })
    return null
  }
})
