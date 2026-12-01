/**
 * Move legacy timeline wavs out of Convex `_storage` into the home-lab timeline store.
 * Object keys are derived from each file's timeline row exactly like the inference Worker does
 * (`timeline/<clerkId>/<device>/<startedAt>.wav`, see timelineObjectKey), so refine can read them.
 *
 * Three modes. Every mode keeps the dry run (DRY_RUN=1 or --dry-run: nothing is uploaded, linked
 * or deleted) and the MAX_BYTES guard (default 700 MB per run).
 *
 * 1. Copy from a snapshot export. Works while the deployment is disabled, because exports still do.
 *      npx convex export --include-file-storage --path backup.zip && unzip backup.zip -d export/
 *      TIMELINE_STORE_URL=... TIMELINE_STORE_SECRET=... \
 *        node scripts/migrate-convex-storage-to-r2.mjs --from-export export/ --manifest manifest.jsonl
 *    Checks each file's size and sha256 against _storage/documents.jsonl, uploads it, verifies it by
 *    GET and appends {storageId,rowId,key,size,sha256} to the manifest. It never links or deletes.
 *
 * 2. Link (and optionally drop) from that manifest, once Convex functions serve again.
 *      CONVEX_DEPLOY_KEY=... TIMELINE_STORE_URL=... TIMELINE_STORE_SECRET=... \
 *        node scripts/migrate-convex-storage-to-r2.mjs --link manifest.jsonl [--drop]
 *    Re-verifies every object by GET first. `--drop` calls timeline:dropStorage, the only path that
 *    deletes a Convex file, and only after the row points at the verified key.
 *
 * 3. Live (old behaviour): page Convex storage, copy, verify, link, drop. Needs functions serving
 *    and counts against Convex egress. Pass --no-drop to keep the Convex files.
 *
 * The secret is never printed. Anything that does not verify stays in Convex and is listed.
 */
import { createHash, createHmac } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync, createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const option = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

const dryRun = flag('--dry-run') || process.env.DRY_RUN === '1'
const exportDir = option('--from-export')
const linkManifest = option('--link')
const manifestPath = option('--manifest') ?? 'convex-storage-manifest.jsonl'
const storeUrl = (process.env.TIMELINE_STORE_URL ?? '').replace(/\/+$/, '')
const storeSecret = process.env.TIMELINE_STORE_SECRET ?? ''
// Serving a Convex file counts as data egress (free plan: 1 GB a month). Reading an export folder
// does not, but the cap still bounds one run's uploads; raise MAX_BYTES on purpose.
const maxBytes = Number(process.env.MAX_BYTES ?? 700_000_000)

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (!dryRun && (!storeUrl || storeSecret.length < 32))
  fail('TIMELINE_STORE_URL and TIMELINE_STORE_SECRET are required. Nothing was copied or deleted.')
if ((linkManifest || !exportDir) && !process.env.CONVEX_DEPLOY_KEY)
  fail('CONVEX_DEPLOY_KEY is not set. Nothing was copied or deleted.')

/** Same as timelineObjectKey in apps/inference-worker/src/timeline.ts. Keep them in step. */
function timelineObjectKey(clerkId, device, startedAt) {
  const part = (value) => encodeURIComponent(value).slice(0, 180)
  return `timeline/${part(clerkId)}/${part(device)}/${part(startedAt)}.wav`
}

/** Convex keeps sha256 as base64; accept hex too. */
function shaMatches(bytes, expected) {
  const digest = createHash('sha256').update(bytes).digest()
  return expected === digest.toString('base64') || expected === digest.toString('hex')
}

function storePath(key) {
  return `/objects/${key.split('/').map(encodeURIComponent).join('/')}`
}

async function signedStore(method, key, body) {
  const path = storePath(key)
  const sha = createHash('sha256').update(body).digest('hex')
  const ts = String(Date.now())
  const signature = createHmac('sha256', storeSecret).update(`${method}\n${path}\n${ts}\n${sha}`).digest('hex')
  return await fetch(`${storeUrl}${path}`, {
    method,
    headers: {
      'x-timeline-ts': ts,
      'x-timeline-sha256': sha,
      'x-timeline-signature': signature,
      'content-type': 'application/octet-stream'
    },
    body: method === 'GET' ? undefined : body
  })
}

/** GET the object back and check it byte for byte against size and sha256. */
async function storedMatches(key, size, sha256) {
  const res = await signedStore('GET', key, Buffer.alloc(0))
  if (!res.ok) return false
  const stored = Buffer.from(await res.arrayBuffer())
  return stored.length === size && shaMatches(stored, sha256)
}

/** Upload then verify. Returns null on success, or why it failed. */
async function upload(key, bytes, size, sha256) {
  const put = await signedStore('PUT', key, bytes)
  if (!put.ok) return `store upload HTTP ${put.status}`
  if (!(await storedMatches(key, size, sha256))) return 'stored object did not match sha256 or size'
  return null
}

function convex(functionName, args) {
  const run = spawnSync('npx', ['convex', 'run', functionName, JSON.stringify(args)], {
    cwd: root,
    encoding: 'utf8',
    env: process.env
  })
  if (run.status !== 0) fail(`convex run ${functionName} failed.\n${(run.stderr || run.stdout || '').slice(0, 500)}`)
  const line = (run.stdout || '').trim().split('\n').filter(Boolean).at(-1) ?? ''
  return JSON.parse(line)
}

async function* jsonl(path) {
  if (!existsSync(path)) return
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of lines) if (line.trim()) yield JSON.parse(line)
}

const kept = []
let done = 0
let bytesOut = 0

async function fromExport(dir) {
  dir = resolve(dir)
  if (!existsSync(dir) || !statSync(dir).isDirectory())
    fail(`${dir} is not a folder. Unzip the export first. Nothing was copied.`)
  const storageDir = join(dir, '_storage')
  const users = new Map()
  for await (const u of jsonl(join(dir, 'users', 'documents.jsonl'))) users.set(u._id, u.clerkId)
  const rowsByAudio = new Map()
  for await (const r of jsonl(join(dir, 'timelineChunks', 'documents.jsonl')))
    if (r.audio) rowsByAudio.set(r.audio, r)
  const already = new Set()
  for await (const m of jsonl(manifestPath)) already.add(m.storageId)
  const names = existsSync(storageDir) ? readdirSync(storageDir) : []
  const fileFor = (id) => {
    const name = names.find((n) => n === id || n.startsWith(`${id}.`))
    return name ? join(storageDir, name) : null
  }

  for await (const meta of jsonl(join(storageDir, 'documents.jsonl'))) {
    const id = meta._id
    if (already.has(id)) continue
    const row = rowsByAudio.get(id)
    const clerkId = row && users.get(row.userId)
    if (!row || !clerkId) {
      kept.push({ id, reason: 'no timeline row or user for this file' })
      continue
    }
    const path = fileFor(id)
    if (!path) {
      kept.push({ id, reason: 'file missing from the export' })
      continue
    }
    const bytes = readFileSync(path)
    if (bytes.length !== meta.size || !shaMatches(bytes, meta.sha256)) {
      kept.push({ id, reason: 'export file did not match size or sha256' })
      continue
    }
    if (bytesOut + bytes.length > maxBytes) {
      kept.push({ id, reason: `stopped before ${bytes.length} bytes would pass MAX_BYTES (${maxBytes})` })
      continue
    }
    const key = timelineObjectKey(clerkId, row.device, row.startedAt)
    bytesOut += bytes.length
    if (dryRun) {
      console.log(`would copy ${id} -> ${key} (${bytes.length} bytes)`)
      done++
      continue
    }
    const why = await upload(key, bytes, meta.size, meta.sha256)
    if (why) {
      kept.push({ id, reason: why })
      continue
    }
    appendFileSync(
      manifestPath,
      JSON.stringify({ storageId: id, rowId: row._id, key, size: meta.size, sha256: meta.sha256 }) + '\n'
    )
    done++
  }
  console.log(
    `${dryRun ? 'dry run: would copy' : 'copied and verified'} ${done}, ${bytesOut} bytes, kept ${kept.length}. ` +
      'Nothing in Convex was linked or deleted.'
  )
}

async function linkFrom(path, drop) {
  for await (const m of jsonl(path)) {
    if (dryRun) {
      console.log(`would link ${m.storageId} -> ${m.key}${drop ? ' and drop it' : ''}`)
      done++
      continue
    }
    if (!(await storedMatches(m.key, m.size, m.sha256))) {
      kept.push({ id: m.storageId, reason: 'stored object no longer matches; not linked' })
      continue
    }
    const args = { storageId: m.storageId, objectKey: m.key, sha256: m.sha256, size: m.size }
    const linked = convex('timeline:linkStorage', args)
    if (!linked.ok) {
      kept.push({ id: m.storageId, reason: `link refused: ${linked.reason}` })
      continue
    }
    if (drop) {
      const dropped = convex('timeline:dropStorage', args)
      if (!dropped.ok) {
        kept.push({ id: m.storageId, reason: `delete refused: ${dropped.reason}` })
        continue
      }
    }
    done++
  }
  console.log(`${dryRun ? 'dry run: would ' : ''}link${drop ? ' and drop' : ''} ${done}, kept ${kept.length}`)
}

async function live(drop) {
  let cursor = null
  for (;;) {
    const page = convex('timeline:storagePage', { cursor, numItems: 20 })
    for (const file of page.files) {
      if (!file.row) {
        kept.push({ id: file.id, reason: 'no timeline row or user for this file' })
        continue
      }
      const key = timelineObjectKey(file.row.clerkId, file.row.device, file.row.startedAt)
      if (bytesOut + file.size > maxBytes) {
        kept.push({ id: file.id, reason: `stopped before ${file.size} bytes would pass MAX_BYTES (${maxBytes})` })
        continue
      }
      if (dryRun) {
        console.log(`would copy ${file.id} -> ${key} (${file.size} bytes)`)
        bytesOut += file.size
        done++
        continue
      }
      const url = convex('timeline:storageUrl', { id: file.id })
      const res = url ? await fetch(url) : null
      if (!res?.ok) {
        kept.push({ id: file.id, reason: url ? `download HTTP ${res.status}` : 'no download url' })
        continue
      }
      const bytes = Buffer.from(await res.arrayBuffer())
      bytesOut += bytes.length
      if (bytes.length !== file.size || !shaMatches(bytes, file.sha256)) {
        kept.push({ id: file.id, reason: 'download did not match Convex metadata' })
        continue
      }
      const why = await upload(key, bytes, file.size, file.sha256)
      if (why) {
        kept.push({ id: file.id, reason: why })
        continue
      }
      const args = { storageId: file.id, objectKey: key, sha256: file.sha256, size: file.size }
      const linked = convex('timeline:linkStorage', args)
      if (!linked.ok) {
        kept.push({ id: file.id, reason: `link refused: ${linked.reason}` })
        continue
      }
      if (drop) {
        const dropped = convex('timeline:dropStorage', args)
        if (!dropped.ok) {
          kept.push({ id: file.id, reason: `delete refused: ${dropped.reason}` })
          continue
        }
      }
      done++
    }
    if (page.isDone) break
    cursor = page.continueCursor
  }
  console.log(`${dryRun ? 'dry run: would copy' : 'copied'} ${done}, ${bytesOut} bytes, kept in Convex ${kept.length}`)
}

if (exportDir) await fromExport(exportDir)
else if (linkManifest) await linkFrom(linkManifest, flag('--drop'))
else await live(!flag('--no-drop'))

for (const item of kept) console.log(`kept ${item.id}: ${item.reason}`)
if (kept.length) process.exitCode = 2
