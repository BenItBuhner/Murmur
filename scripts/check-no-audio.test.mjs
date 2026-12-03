import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, sha256File } from './check-no-audio.mjs'

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'no-audio-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  for (const [name, data] of Object.entries(files)) {
    const p = join(dir, name)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, data)
  }
  execFileSync('git', ['add', '-f', '-A'], { cwd: dir })
  return dir
}
const wav = () => {
  const b = Buffer.alloc(64)
  b.write('RIFF', 0)
  b.write('WAVE', 8)
  return b
}
const names = (bad) => bad.map((b) => b.file).sort()

test('clean tree passes', () => {
  const d = repo({
    'src/a.ts': 'export {}\n',
    'img/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  })
  assert.deepEqual(check(d, { allow: [] }), [])
  rmSync(d, { recursive: true })
})
test('flags audio by extension, by magic bytes under a harmless name, and by split part name', () => {
  const d = repo({
    'a/clip.wav': wav(),
    'a/notes.txt': wav(),
    'dist/x.apk.b64.part1': 'AAAA',
    'z/song.mp3': Buffer.alloc(20),
    'z/shot.png.b64': 'iVBORw0KGgo=',
    'z/c.wav.b64': 'UklGRg=='
  })
  assert.deepEqual(names(check(d, { allow: [] })), [
    'a/clip.wav',
    'a/notes.txt',
    'dist/x.apk.b64.part1',
    'z/c.wav.b64',
    'z/song.mp3'
  ])
  rmSync(d, { recursive: true })
})
test('flags base64-encoded audio and apk parts in text files', () => {
  const enc = (b) =>
    Buffer.concat([b, Buffer.alloc(300000, 7)])
      .toString('base64')
      .replace(/(.{76})/g, '$1\n')
  const apk = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(12)])
  const d = repo({ 'f/dictation.txt': enc(wav()), 'f/build.dat': enc(apk) })
  assert.deepEqual(names(check(d, { allow: [] })), ['f/build.dat', 'f/dictation.txt'])
  rmSync(d, { recursive: true })
})
test('allowlist needs both path and sha256', () => {
  const d = repo({ 'fx/jfk.wav': wav() })
  const sha = sha256File(join(d, 'fx/jfk.wav'))
  assert.deepEqual(check(d, { allow: [{ path: 'fx/jfk.wav', sha256: sha }] }), [])
  const bad = check(d, { allow: [{ path: 'fx/jfk.wav', sha256: 'f'.repeat(64) }] })
  assert.equal(bad.length, 1)
  assert.match(bad[0].reasons.join(), /sha256 mismatch/)
  assert.equal(check(d, { allow: [{ path: 'other.wav', sha256: sha }] }).length, 1)
  rmSync(d, { recursive: true })
})
