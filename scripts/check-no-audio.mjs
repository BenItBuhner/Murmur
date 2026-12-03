#!/usr/bin/env node
// Fails when the repository tree contains recorded audio (or audio/APK payloads smuggled in as
// text). Real dictations are user data: they must never be committed, in any encoding.
//
// Checks every tracked file (git ls-files):
//   1. extension deny-list (wav, mp3, flac, ogg, m4a, webm, opus, ... plus .apk/.aab, base64
//      copies such as clip.wav.b64 / app.apk.b64, and split parts such as *.part0 / *.apk.b64.part1)
//   2. container magic bytes, whatever the file is called (RIFF/WAVE, fLaC, OggS, ID3, MPEG audio
//      frames, ISO-BMFF audio/video, EBML/WebM)
//   3. text files that are base64 of any of the above, or of an APK/zip, or just one huge base64
//      blob (the way recordings and APKs were split into parts before)
//
// Exceptions live in scripts/audio-allowlist.json and must match BOTH path and sha256, so a
// different recording cannot replace an allowed file under the same name.
//
//   node scripts/check-no-audio.mjs            check the tracked tree (CI)
//   node scripts/check-no-audio.mjs --list     print what is allowed and why
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const AUDIO_EXT = new Set([
  'wav',
  'wave',
  'mp3',
  'mp2',
  'flac',
  'ogg',
  'oga',
  'opus',
  'm4a',
  'm4b',
  'aac',
  'webm',
  'mka',
  'amr',
  '3gp',
  '3ga',
  'caf',
  'aif',
  'aiff',
  'aifc',
  'wma',
  'weba',
  'mp4',
  'mov',
  'm4v',
  'mkv',
  'pcm',
  'au',
  'snd',
  'apk',
  'aab'
])
// "<name>.<kind>.b64" is a base64 copy of <name>.<kind>; plain image .b64 files (screenshots) are fine.
const B64_EXT = new Set(['b64', 'base64'])
const PART_RE = /\.part[0-9]+$/i

export function magicKind(buf) {
  if (buf.length < 12) return null
  const s = (a, b) => buf.toString('latin1', a, b)
  if (s(0, 4) === 'RIFF' && (s(8, 12) === 'WAVE' || s(8, 12) === 'AVI ')) return 'wav'
  if (s(0, 4) === 'fLaC') return 'flac'
  if (s(0, 4) === 'OggS') return 'ogg'
  if (s(0, 3) === 'ID3') return 'mp3'
  if (buf[0] === 0xff && [0xfb, 0xfa, 0xf3, 0xf2, 0xe3, 0xe2].includes(buf[1])) return 'mp3'
  if (s(4, 8) === 'ftyp') return 'mp4/m4a'
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm/mkv'
  if (s(0, 4) === 'FORM' && ['AIFF', 'AIFC'].includes(s(8, 12))) return 'aiff'
  if (s(0, 6) === '#!AMR\n') return 'amr'
  return null
}

const B64_LINE = /^[A-Za-z0-9+/=\r\n]+$/
function base64Kind(head) {
  // head: first bytes of a file as a latin1 string. Returns what a base64 file decodes to.
  const compact = head.replace(/[\r\n]/g, '')
  if (compact.length < 256 || !B64_LINE.test(head)) return null
  const bytes = Buffer.from(compact.slice(0, compact.length - (compact.length % 4)), 'base64')
  const m = magicKind(bytes)
  if (m) return `base64 ${m}`
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)
    return 'base64 zip/apk'
  return null
}

function readHead(path, n) {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(n, size))
    readSync(fd, buf, 0, buf.length, 0)
    return { buf, size }
  } finally {
    closeSync(fd)
  }
}

export function classify(path, absPath) {
  const reasons = []
  const base = path.split('/').pop().toLowerCase()
  const ext = base.includes('.') ? base.split('.').pop() : ''
  if (AUDIO_EXT.has(ext)) reasons.push(`extension .${ext}`)
  const stem = base.replace(PART_RE, '')
  const stemExt = stem.includes('.') ? stem.split('.').pop() : ''
  if (B64_EXT.has(stemExt)) {
    const inner = stem.slice(0, -(stemExt.length + 1))
    const innerExt = inner.includes('.') ? inner.split('.').pop() : ''
    if (AUDIO_EXT.has(innerExt)) reasons.push(`base64 copy of .${innerExt}`)
  }
  if (PART_RE.test(base)) reasons.push('split part (*.partN)')
  const { buf, size } = readHead(absPath, 4096)
  const m = magicKind(buf)
  if (m) reasons.push(`${m} container`)
  else if (size > 100_000) {
    const b = base64Kind(buf.toString('latin1'))
    if (b) reasons.push(b)
    else if (size > 5_000_000 && B64_LINE.test(buf.toString('latin1')))
      reasons.push('huge base64 blob')
  }
  return reasons
}

export function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

export function check(root, allowlist) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28 })
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
  const allowed = new Map((allowlist.allow ?? []).map((a) => [a.path, a.sha256]))
  const bad = []
  for (const f of files) {
    const abs = join(root, f)
    if (!existsSync(abs)) continue
    const reasons = classify(f, abs)
    if (!reasons.length) continue
    if (allowed.has(f)) {
      if (allowed.get(f) === sha256File(abs)) continue
      reasons.push('allowlisted path but the content changed (sha256 mismatch)')
    }
    bad.push({ file: f, reasons })
  }
  return bad
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(here, '..')
  const allowlist = JSON.parse(readFileSync(join(here, 'audio-allowlist.json'), 'utf8'))
  if (process.argv.includes('--list')) {
    for (const a of allowlist.allow) console.log(`${a.path}  ${a.sha256.slice(0, 12)}  ${a.reason}`)
    process.exit(0)
  }
  const bad = check(root, allowlist)
  if (bad.length) {
    console.error('Recorded audio, audio payloads or APK parts must not be committed:\n')
    for (const b of bad) console.error(`  ${b.file}\n    -> ${b.reasons.join('; ')}`)
    console.error(
      '\nDictations are user data. Keep recordings out of git: generate or synthesize test audio in\n' +
        'the test, or fetch public-domain clips at run time. APKs and installers belong in release\n' +
        'assets, not in the tree. A clip may only be allowlisted in scripts/audio-allowlist.json (path +\n' +
        'sha256 + reason) when it is public-domain or synthesized.'
    )
    process.exit(1)
  }
  console.log('check-no-audio: ok')
}
