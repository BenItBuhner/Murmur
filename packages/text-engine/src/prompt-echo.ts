/**
 * Whisper-family models read the prompt as the transcript of the audio before the clip. Given a
 * clip with no speech in it (background noise, a phone being handled, the tap that stops a
 * dictation), they can answer with the prompt itself: Oct 29 2026, a noise-only release tail came
 * back as "Dictation with punctuation." and was typed after the dictation. Reproduced on the
 * production models: 2 s of -40 dB noise with "Vocabulary: …. Dictation with punctuation." as the
 * prompt answers exactly that, every time; real speech, even quiet, never does.
 *
 * A sentence that is nothing but a run of the prompt's own words, and that cannot be the speaker
 * (it holds the style hint's "punctuation" or opens with "Vocabulary"), is dropped. Ordinary
 * sentences that merely mention a vocabulary term are kept. Mirrored in
 * apps/android/.../text/PromptEcho.kt.
 */

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu
const SENTENCE = /[^.!?…]*[.!?…]+["')\]]*\s*|[^.!?…]+$/gu

function wordsOf(s: string): string[] {
  return (s.match(WORD) ?? []).map((w) => w.toLowerCase().replace(/’/g, "'"))
}

/** Does `run` appear in `words` as consecutive words? */
function isRunOf(words: readonly string[], run: readonly string[]): boolean {
  if (!run.length || run.length > words.length) return false
  outer: for (let i = 0; i + run.length <= words.length; i++) {
    for (let j = 0; j < run.length; j++) if (words[i + j] !== run[j]) continue outer
    return true
  }
  return false
}

/** One sentence of a transcript is the prompt read back. */
export function isPromptEcho(sentence: string, prompt: string | null | undefined): boolean {
  if (!prompt) return false
  const s = wordsOf(sentence)
  if (s.length < 2) return false
  if (!s.includes('punctuation') && s[0] !== 'vocabulary') return false
  return isRunOf(wordsOf(prompt), s)
}

/**
 * The transcript without sentences that are the prompt read back, and without a lone mark the
 * model gives for silence ("."). Unchanged (same string) when there is nothing to drop.
 */
export function stripPromptEcho(text: string, prompt: string | null | undefined): string {
  if (!text) return text
  if (!/[\p{L}\p{N}]/u.test(text)) return text.trim() ? '' : text
  if (!prompt) return text
  const sentences = text.match(SENTENCE) ?? [text]
  const keep = sentences.filter((s) => !isPromptEcho(s, prompt))
  if (keep.length === sentences.length) return text
  return keep.join('').trim()
}

/**
 * A sentence that opens with the first words of one of the prompt's own sentences but goes on
 * with something else: the prompt leaking into speech it could not decode. Nov 27 2026: the last
 * 21 s of a 3:48 hands-free take came back as "Dictation with a modern history of the image…
 * Dictation with a standard text, which is dedicated to the end of the image." over real speech.
 * An exact read-back is isPromptEcho; this catches the paraphrase. Only a suspicion: the gateway
 * decodes the clip again without the prompt and keeps whichever answer has no leak.
 */
export function promptLeakAt(text: string, prompt: string | null | undefined): number {
  if (!text || !prompt) return -1
  const openers = (prompt.match(SENTENCE) ?? [])
    .map((s) => wordsOf(s))
    // Only the style hint ("Dictation with punctuation."): a carried seam or the vocabulary
    // list are the speaker's own words, which they may well say again.
    .filter((w) => w.includes('punctuation') && w[0] !== 'vocabulary')
    .map((w) => w.slice(0, 2))
    .filter((w) => w.length === 2)
  if (!openers.length) return -1
  let at = 0
  for (const s of text.match(SENTENCE) ?? [text]) {
    const w = wordsOf(s)
    if (w.length >= 2 && openers.some((o) => o[0] === w[0] && o[1] === w[1])) return at + (s.length - s.trimStart().length)
    at += s.length
  }
  return -1
}

/** The transcript cut before a prompt leak (see promptLeakAt); unchanged when there is none. */
export function cutPromptLeak(text: string, prompt: string | null | undefined): string {
  const at = promptLeakAt(text, prompt)
  return at < 0 ? text : text.slice(0, at).trimEnd()
}
