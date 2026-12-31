import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type { HotkeyAction } from '@core/hotkey/engine'
import { adaptiveThreshold, analyze, frameLevelsDb, trimSilence } from '@core/audio/vad'
import {
  getSttProvider,
  SttError,
  transcribeComplete,
  type CompleteResult,
  type InferenceTier,
  type TranscribeOutput
} from '@core/stt'
import type { LlmConfig } from '@core/llm/client'
import {
  STT_BASE_PROMPT,
  buildCommandMessages,
  buildSttPrompt,
  classifyApp,
  cleanModelOutput,
  countWords,
  finish,
  endingKept,
  formatTranscript,
  resolveStyle,
  type AppContext,
  layoutPossible,
  type FormatContext,
  type Layout,
  type FormatInput,
  type ResolvedStyle,
  isSilentStockPhrase,
  stripPromptEcho,
  joinPieces,
  joinSeam,
  rawSeamContinues,
  lastSentenceStart,
  seamContext,
  stripEcho,
  wantsLayout,
  evenParagraphs,
  suspectTail,
  type LayoutResult
} from '@engine'
import {
  FAST_SKIP_DETAIL,
  MURMUR_ERROR_CODES,
  effectiveSpeed,
  formattingModeAt,
  type ServiceNotice,
  type SpeedOutcome
} from '@shared/inference'
import { isPlanLimit, type LimitNotice } from '@shared/limits'
import { sessionDurationLimitMs, type Settings } from '@shared/settings'
import type {
  ActiveWindowInfo,
  DictationMode,
  HistoryEntry,
  LlmStatus,
  OverlayState,
  StageTimings
} from '@shared/types'
import type { RetryResult, SoundName } from '@shared/ipc'
import { createLogger } from '../logger'
import { localDay } from '../cloud/reducers'
import type { Recorder } from '../audio/recorder'
import { DEFAULT_CHUNK_PLAN } from '@core/audio/chunker'
import type { PartialStore } from '../store/partials'
import { RollingLayout } from './rolling-layout'
import { dropUnspokenEnding } from './unspoken'
import {
  ChunkStreamer,
  LONG_CLIP_SEC,
  LONG_FORMAT_WORDS,
  formatGroups,
  limiter,
  transcribeInPieces,
  type TailSpeculation
} from './streaming'
import { dictateRelease, prewarmGateway } from '@core/stt/openai-compatible'
import { encodeWavPcm16 } from '@core/audio/wav'
import { MURMUR_PROVIDER } from '@shared/inference'
import type { HookService } from '../hotkeys/hook'
import type { FormatOutcome, Formatter, InferenceRouter, ResolvedStt } from '../inference/router'
import type { SettingsStore } from '../store/settings'
import type { HistoryStore } from '../store/history'
import type { RecordingStore } from '../store/recordings'
import { injectText, readSelection, type InjectResult } from '../inject'
import { sendToEphemeris, type EphemerisTranscript } from '@core/ephemeris'

const log = createLogger('session')
const ephemerisLog = createLogger('ephemeris')
const SAMPLE_RATE = 16000

interface ActiveSession {
  id: string
  mode: DictationMode
  startedAt: number
  locked: boolean
  windowInfo: Promise<ActiveWindowInfo>
  elapsedTimer: NodeJS.Timeout | null
  maxTimer: NodeJS.Timeout | null
  /** The stand-in clip (MURMUR_TEST_AUDIO_FILE) is spent; a microphone never says so. */
  inputEnded: boolean
  /** Started with the Ephemeris note chord: the text goes to Ephemeris, not the cursor. */
  ephemerisNote?: boolean
  /** Long dictations to Murmur's gateway go up in pieces while they are spoken. */
  stream?: ChunkStreamer<TailSpec>
  streamFormats?: Promise<FormatOutcome | 'empty' | null>[]
  /** Paragraphs and lists for the pieces, worked out while the user keeps talking. */
  streamLayout?: RollingLayout
  streamListener?: (id: string, samples: number) => void
}

/** The unfinished stretch after the last piece, transcribed and formatted up to a pause. */
interface TailSpec {
  text: string
  format: Promise<FormatOutcome | 'empty' | null>
}

/** What was already transcribed while the user spoke: the samples covered and their texts. */
interface StreamedPrefix {
  samples: number
  texts: Promise<string[]>
  /** Each piece's own text, and where its audio sits in the recording, to resend it alone. */
  pieces?: Promise<string>[]
  ranges?: Array<[number, number]>
  /** A speculation on the stretch after the pieces; the rest of the audio starts at its samples. */
  spec?: TailSpeculation<TailSpec>
  /**
   * Each piece formatted on the gateway as soon as its text arrived (precision mode only), in
   * order: 'empty' for a piece with no speech, null where speculation was not possible.
   */
  formats: Promise<FormatOutcome | 'empty' | null>[]
  /** The pieces' layout while recording (smart formatting into a document, email or notes). */
  layout?: RollingLayout
}

/** A formatting outcome whose layout is settled (laid out while recording); none runs after. */
type LaidOut = { laidOut?: true }

/** Streamed pieces and the tail, for formatting the tail alone at release. */
type StreamedStt = CompleteResult & {
  streamed?: { texts: string[]; tail: string; spec?: TailSpec }
}

/** What the formatter is told about a piece of a longer dictation. */
const PIECE_NOTE =
  'This transcript is one part of a longer dictation and may stop mid-sentence; if it does, leave the end unpunctuated.'

/**
 * Context for formatting one piece of a streamed dictation: the piece before it stands in for the
 * text before the cursor (when the platform gave none, or after it), and a piece that is not the
 * last may stop mid-sentence.
 */
function pieceContext(ctx: FormatContext, before: string, last = false): FormatContext {
  const prior = seamContext(before)
  return {
    ...ctx,
    precedingText: prior ? `${ctx.precedingText ?? ''} ${prior}`.trim() : ctx.precedingText,
    instructions: last
      ? ctx.instructions
      : [ctx.instructions?.trim(), PIECE_NOTE].filter(Boolean).join(' ')
  }
}

/**
 * The whole transcript through the formatting model. A long one (a dictation whose pieces were not
 * formatted while recording) goes in groups, two at a time, each told the end of the one before:
 * one huge request would be the slowest, and its answer is capped at 4,096 tokens.
 */
async function formatLong(formatter: Formatter, input: FormatInput): Promise<FormatOutcome> {
  if (countWords(input.transcript) <= LONG_FORMAT_WORDS) return formatter.format(input)
  const groups = formatGroups(input.transcript)
  const run = limiter(2)
  const parts = await Promise.all(
    groups.map((g, i) =>
      run(() =>
        formatter.format({
          ...input,
          transcript: g.trim(),
          context: pieceContext(input.context, i ? groups[i - 1] : '', i === groups.length - 1)
        })
      ).then((out) => {
        // A paragraph or list break at the cut between groups is put back after the model.
        const brk = /\s+$/.exec(g)?.[0] ?? ''
        return brk.includes('\n') ? { ...out, text: out.text.trimEnd() + brk } : out
      })
    )
  )
  return joinFormatted(parts)
}

/** Pieces formatted separately, joined in order with their seams repaired; the last decides Enter. */
function joinFormatted(parts: FormatOutcome[], continues: readonly boolean[] = []): FormatOutcome {
  const rank: Record<string, number> = {
    used: 0,
    'skipped-clean': 1,
    skipped: 2,
    rejected: 3,
    failed: 4
  }
  const worst = parts.reduce((a, b) =>
    (rank[b.status.outcome] ?? 0) > (rank[a.status.outcome] ?? 0) ? b : a
  )
  const usedPart = parts.find((p) => p.status.outcome === 'used')
  const stages: string[] = []
  for (const p of parts) for (const st of p.stages) if (!stages.includes(st)) stages.push(st)
  return {
    text: joinPieces(
      parts.map((p) => p.text),
      continues
    ).text,
    pressEnter: parts[parts.length - 1].pressEnter,
    modelText: parts.every((p) => p.modelText !== undefined)
      ? joinPieces(
          parts.map((p) => p.modelText!),
          continues
        ).text
      : undefined,
    llmMs: parts[parts.length - 1].llmMs,
    // A piece the model left as it was, or a short tail formatted by rules, does not make the
    // dictation "not formatted": with any part from the model and none rejected or failed, it was
    // (Oct 15: a 5-minute dictation with 13 formatted pieces was recorded as llmUsed=false).
    status:
      worst.status.outcome === 'used' ||
      (usedPart && (rank[worst.status.outcome] ?? 0) <= rank.skipped)
        ? {
            ...(usedPart ?? worst).status,
            detail: `${parts.length} pieces, formatted while speaking`
          }
        : worst.status,
    stages,
    limit: parts.find((p) => p.limit)?.limit
  }
}

/** One run of the pipeline: a dictation that was just spoken, or a stored one sent again. */
interface ProcessJob {
  id: string
  /** The release passed its deadline and the user was offered Retry: a late answer is dropped. */
  abandoned?: boolean
  mode: DictationMode
  windowInfo: Promise<ActiveWindowInfo>
  /** File name of the stored audio, when it was kept. */
  recording?: string
  /**
   * The audio being written to disk, alongside the release (a 25-minute WAV is 48 MB, and
   * waiting for it held every long release by half a second). `recording` is set once it settles.
   */
  stored?: Promise<void>
  /** Sent again: the failed entry this run replaces. */
  previous?: HistoryEntry
  /** How many times this audio has now been sent for transcription. */
  attempts: number
  /**
   * Type the text into the focused field. A retry started from the History page only copies it:
   * the focused field would be the settings window itself.
   */
  inject: boolean
  /** An Ephemeris note: sent there instead of typed (core/ephemeris.ts). */
  ephemerisNote?: boolean
}

/**
 * What a finished dictation would send to Ephemeris, or null when it sends nothing: the
 * integration is off, the session was a command (an edit of a selection, not something said),
 * or in `notes-hotkey` mode the session was not started with the note chord.
 */
function ephemerisPayload(
  cfg: Settings['ephemeris'],
  job: ProcessJob,
  text: string,
  recordMs: number,
  app: string
): EphemerisTranscript | null {
  if (!cfg.enabled || job.mode === 'command') return null
  if (cfg.mode === 'notes-hotkey' && !job.ephemerisNote) return null
  const endedAt = job.previous?.createdAt ?? Date.now()
  return {
    text: text.trim(),
    kind: 'note',
    app: app || undefined,
    startedAt: new Date(endedAt - recordMs).toISOString(),
    endedAt: new Date(endedAt).toISOString()
  }
}

type ProcessOutcome =
  | { ok: true; entry: HistoryEntry }
  /** `recorded`: the failure is in History (with the audio) and can be sent again. */
  | { ok: false; error: string; recorded: boolean }

/** Voiced time below which a tail that reads as a stock phrase is taken for silence. */
/** How long release waits for a speculation already running before sending the whole tail. */
export const SPEC_RELEASE_GRACE_MS = 150
/** The stop skips the post-roll when this much audio before it held no speech (Android QUIET_STOP_MS). */
export const QUIET_STOP_MS = 300
/** The renderer's post-roll before it flushes (renderer/overlay/capture.ts STOP_POST_ROLL_MS). */
export const STOP_POST_ROLL_MS = 200
/**
 * How long past the post-roll the stop waits for the renderer to confirm (was 1.2 s in all). Only a
 * slow renderer waits it out; past it the flushed last chunk is lost, so it is not cut too fine.
 */
export const STOP_CONFIRM_GRACE_MS = 600
/** Less voiced audio than this after the speculation's pause: nothing was said after it (Android: Hallucination.MIN_SPEECH_MS). */
export const QUIET_AFTER_SPEC_MS = 120
/**
 * Formats made while speaking share one wait at release (Android FORMAT_WAIT_MS): past it the whole
 * text is formatted now, which is quicker than waiting longer for a model that is stuck.
 */
export const FORMAT_WAIT_MS = 3_000

export interface SessionDeps {
  settings: SettingsStore
  history: HistoryStore
  recorder: Recorder
  recordings: Pick<RecordingStore, 'save' | 'read' | 'has' | 'delete'>
  hook: HookService
  /** Where speech and formatting requests go (the instance's models or the user's own provider). */
  inference: InferenceRouter
  overlay: { setState: (s: OverlayState) => void; playSound: (n: SoundName) => void }
  getActiveWindow: () => Promise<ActiveWindowInfo>
  /** Text before the caret in the focused field ('' when it cannot be read); optional. */
  getPrecedingText?: () => Promise<string>
  /** Streamed pieces' texts kept on disk while a dictation runs (crash recovery); optional. */
  partials?: Pick<PartialStore, 'save' | 'clear'>
}

/**
 * Orchestrates one dictation from hotkey to inserted text and records where the time went.
 * Recording of a new session may begin while the previous one is still transcribing; insertion
 * is serialized through a queue so text always lands in the order it was spoken.
 */
export class DictationController extends EventEmitter {
  enabled = true
  private active: ActiveSession | null = null
  private processing = 0
  private injectQueue: Promise<void> = Promise.resolve()

  constructor(private deps: SessionDeps) {
    super()
    // A clip standing in for the microphone (MURMUR_TEST_AUDIO_FILE) says when it is spent.
    this.deps.recorder.on('ended', (id: string) => this.onInputEnded(id))
  }

  get isListening(): boolean {
    return this.active !== null
  }

  get isBusy(): boolean {
    return this.processing > 0
  }

  handle(action: HotkeyAction): void {
    if (!this.enabled) return
    switch (action.type) {
      case 'start':
        this.start(action.mode, action.target)
        break
      case 'lock':
        this.lock()
        break
      case 'stop':
        void this.stop()
        break
      case 'cancel':
        this.cancel()
        break
    }
  }

  /** Tray/UI button: toggles a hands-free session. */
  toggle(): void {
    if (!this.enabled) return
    if (this.active) {
      this.deps.hook.notifySessionEnded()
      void this.stop()
    } else {
      this.deps.hook.notifySessionStarted('hands-free')
      this.start('hands-free')
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    if (!enabled && this.active) this.cancel()
    if (!enabled) this.deps.overlay.setState({ phase: 'disabled' })
    else this.deps.overlay.setState({ phase: 'idle' })
    this.emit('enabled', enabled)
  }

  // ---- lifecycle ----------------------------------------------------------------------------

  private start(mode: DictationMode, target?: 'ephemeris'): void {
    if (this.active) {
      log.debug('start ignored: session already active')
      return
    }
    const s = this.deps.settings.get()
    const id = randomUUID()
    const session: ActiveSession = {
      id,
      mode,
      startedAt: performance.now(),
      locked: mode === 'hands-free',
      windowInfo: this.windowWithText(),
      elapsedTimer: null,
      maxTimer: null,
      inputEnded: false,
      ephemerisNote: target === 'ephemeris' && mode !== 'command'
    }
    this.active = session
    // Audio first: every millisecond before capture starts is a clipped first word.
    this.deps.recorder.start(id, mode !== 'command' && s.audio.preBufferMs > 0)
    if (mode !== 'command' && process.env.MURMUR_NO_STREAMING !== '1')
      this.startStreaming(session, s)
    this.deps.overlay.setState({ phase: 'listening', mode, locked: session.locked, elapsedSec: 0 })
    if (s.general.sounds) this.deps.overlay.playSound(mode === 'command' ? 'lock' : 'start')
    session.elapsedTimer = setInterval(() => {
      if (this.active !== session) return
      this.deps.overlay.setState({
        phase: 'listening',
        mode: session.mode,
        locked: session.locked,
        elapsedSec: Math.round((performance.now() - session.startedAt) / 1000)
      })
    }, 1000)
    const durationLimitMs = sessionDurationLimitMs(s.audio)
    if (durationLimitMs !== null) {
      session.maxTimer = setTimeout(() => {
        if (this.active === session) {
          log.info('max duration reached; stopping')
          this.deps.hook.notifySessionEnded()
          void this.stop()
        }
      }, durationLimitMs)
    }
    this.emit('state', 'listening')
    const note = session.ephemerisNote ? ' (ephemeris note)' : ''
    log.info(`session ${id.slice(0, 8)} start mode=${mode}${note}`)
  }

  private lock(): void {
    if (!this.active) return
    this.active.locked = true
    if (this.active.mode === 'hold') this.active.mode = 'hands-free'
    if (this.active.inputEnded) {
      // Locking a session whose stand-in microphone is already spent: nothing left to wait for.
      this.deps.hook.notifySessionEnded()
      void this.stop()
      return
    }
    this.deps.overlay.setState({
      phase: 'listening',
      mode: 'hands-free',
      locked: true,
      elapsedSec: Math.round((performance.now() - this.active.startedAt) / 1000)
    })
    if (this.deps.settings.get().general.sounds) this.deps.overlay.playSound('lock')
  }

  /**
   * The audio source ran dry; a microphone never does, a fixture clip does. A held key keeps the
   * session open until it is released, as with a microphone in a room gone quiet; a hands-free
   * session has nothing left to wait for and stops as if the user had stopped it.
   */
  private onInputEnded(id: string): void {
    const session = this.active
    if (!session || session.id !== id) return
    session.inputEnded = true
    if (!session.locked) return
    log.info(`session ${id.slice(0, 8)}: fixture audio finished; stopping the hands-free session`)
    this.deps.hook.notifySessionEnded()
    void this.stop()
  }

  private cancel(): void {
    const session = this.active
    if (!session) return
    this.clearTimers(session)
    this.active = null
    this.stopStreaming(session)
    this.deps.recorder.cancel(session.id)
    this.deps.partials?.clear(session.id)
    this.deps.overlay.setState({ phase: 'idle' })
    if (this.deps.settings.get().general.sounds) this.deps.overlay.playSound('cancel')
    this.emit('state', 'idle')
    log.info(`session ${session.id.slice(0, 8)} cancelled`)
  }

  /**
   * The speech threshold (dB) when the last QUIET_STOP_MS of the recording so far held no speech
   * (Android silentAtStop), else null.
   */
  private silentAtStop(id: string, floorDb: number): number | null {
    const recorder = this.deps.recorder as Partial<Recorder>
    if (typeof recorder.read !== 'function' || typeof recorder.sampleCount !== 'function')
      return null
    try {
      const n = recorder.sampleCount(id)
      const recent = recorder.read(id, Math.max(0, n - 5 * SAMPLE_RATE))
      if (recent.length < SAMPLE_RATE) return null
      const end = recent.subarray(recent.length - Math.floor((QUIET_STOP_MS * SAMPLE_RATE) / 1000))
      const threshold = adaptiveThreshold(recent, SAMPLE_RATE, floorDb)
      return analyze(end, { sampleRate: SAMPLE_RATE, thresholdDb: threshold }).speechMs === 0
        ? threshold
        : null
    } catch {
      return null
    }
  }

  private async stop(): Promise<void> {
    const session = this.active
    if (!session) return
    this.clearTimers(session)
    this.active = null
    const stopAt = performance.now()
    const s = this.deps.settings.get()
    if (s.general.sounds) this.deps.overlay.playSound('stop')
    this.deps.overlay.setState({ phase: 'processing', mode: session.mode })
    this.processing++
    this.emit('state', 'processing')
    const job: ProcessJob = {
      id: session.id,
      mode: session.mode,
      windowInfo: session.windowInfo,
      attempts: 1,
      inject: true,
      ephemerisNote: session.ephemerisNote
    }
    try {
      // The last 300 ms before the stop held no speech: the post-roll that catches a last word
      // still sounding has nothing to catch, and the stop skips its 200 ms (Android #134).
      // The renderer may still run the post-roll (a word starting as the key came up), so the
      // grace always covers it; a renderer that answers at once is not held by it.
      const quietDb = this.silentAtStop(session.id, s.audio.silenceThresholdDb)
      const postRoll = quietDb === null
      const pcm = await this.deps.recorder.stop(
        session.id,
        STOP_POST_ROLL_MS + STOP_CONFIRM_GRACE_MS,
        postRoll ? { postRoll } : { postRoll, quietDb }
      )
      const streamed = this.stopStreaming(session)
      // Store the audio before anything can go wrong with it: a failed request is retried from
      // this file, and a kept recording is what History plays back. The write runs alongside
      // the release; whatever records the entry waits for it.
      job.stored = this.storeRecording(session.id, pcm).then((name) => {
        job.recording = name
      })
      // A hard deadline: whatever stalls, the pill never sits on "processing" forever.
      const audioSec = pcm.length / SAMPLE_RATE
      const work = this.process(job, pcm, stopAt, s, streamed)
      const done = await within(work, releaseDeadlineMs(audioSec)).then(
        () => true,
        (err: unknown) => {
          if (err instanceof ReleaseTimeoutError) return false
          throw err
        }
      )
      if (!done) {
        job.abandoned = true
        work.catch(() => undefined)
        log.warn(
          `session ${job.id.slice(0, 8)}: release passed its ${releaseDeadlineMs(audioSec)} ms deadline; offering Retry`
        )
        const timings: StageTimings = {
          recordMs: Math.round(audioSec * 1000),
          vadMs: 0,
          sttMs: 0,
          formatMs: 0,
          llmMs: 0,
          injectMs: 0,
          totalMs: Math.round(performance.now() - stopAt)
        }
        await job.stored
        this.recordFailure(job, '', classifyApp('', ''), timings, null, RELEASE_TIMEOUT_MESSAGE)
        this.showError(RELEASE_TIMEOUT_MESSAGE, job.recording ? job.id : undefined)
      }
    } catch (err) {
      log.error('session processing crashed', err)
      this.showError(friendlyError(err))
    } finally {
      this.deps.partials?.clear(session.id)
      await job.stored
      this.releaseRecording(job)
      this.processing--
      if (!this.active && this.processing === 0) this.emit('state', 'idle')
    }
  }

  /**
   * Send a dictation's stored audio through the pipeline again. `inject` types the result where
   * the cursor is (the pill's Retry button, moments after the failure); without it the text is
   * copied to the clipboard and kept in History (the History page's Retry button).
   */
  async retry(id: string, opts: { inject: boolean }): Promise<RetryResult> {
    if (!this.enabled) return { ok: false, error: 'Murmur is paused' }
    if (this.active) return { ok: false, error: 'Finish the current dictation first' }
    const entry = this.deps.history.get(id)
    if (!entry) return { ok: false, error: 'This dictation is no longer in History' }
    if (entry.finalText) return { ok: false, error: 'This dictation already has its text' }
    if (!this.deps.recordings.has(entry.recording))
      return { ok: false, error: 'The recording of this dictation was not kept' }
    if (entry.mode === 'command' && !opts.inject)
      return { ok: false, error: 'A command needs its selection: retry it from the pill' }
    let pcm: Int16Array
    try {
      pcm = (await this.deps.recordings.read(entry.recording)).pcm
    } catch (err) {
      log.warn(`recording ${entry.recording} unreadable`, err)
      return { ok: false, error: 'The recording could not be read' }
    }
    const s = this.deps.settings.get()
    const stopAt = performance.now()
    this.deps.overlay.setState({ phase: 'processing', mode: entry.mode })
    this.processing++
    this.emit('state', 'processing')
    const job: ProcessJob = {
      id,
      mode: entry.mode,
      // From the pill the target field is still focused; from History the original app is only a
      // name, used for the style rules.
      windowInfo: opts.inject
        ? this.deps.getActiveWindow().catch(() => ({ title: '', app: '' }))
        : Promise.resolve({ title: '', app: entry.appName ?? '' }),
      recording: entry.recording,
      previous: entry,
      attempts: (entry.attempts ?? 1) + 1,
      inject: opts.inject
    }
    log.info(`session ${id.slice(0, 8)} retry #${job.attempts}${opts.inject ? '' : ' (copy only)'}`)
    try {
      const outcome = await this.process(job, pcm, stopAt, s)
      return outcome.ok ? { ok: true } : { ok: false, error: outcome.error }
    } catch (err) {
      log.error('retry crashed', err)
      this.showError(friendlyError(err), id)
      return { ok: false, error: friendlyError(err) }
    } finally {
      this.releaseRecording(job)
      this.processing--
      if (!this.active && this.processing === 0) this.emit('state', 'idle')
    }
  }

  private async storeRecording(id: string, pcm: Int16Array): Promise<string | undefined> {
    if (pcm.length < SAMPLE_RATE * 0.15) return undefined
    try {
      return await this.deps.recordings.save(id, pcm, SAMPLE_RATE)
    } catch (err) {
      log.warn('could not store the recording', err)
      return undefined
    }
  }

  /** After a run: audio that no History entry refers to any more has nothing to be kept for. */
  private releaseRecording(job: ProcessJob): void {
    if (!job.recording) return
    const entry = this.deps.history.get(job.id)
    if (entry?.recording !== job.recording) this.deps.recordings.delete(job.recording)
  }

  /**
   * Transcribe finished 18-30 s stretches while the user keeps talking, so release only waits
   * for the last stretch. Murmur's gateway only: a piece for any other provider fails before a
   * request is made, and the dictation is then transcribed whole as before.
   */
  private startStreaming(session: ActiveSession, s: Settings): void {
    const recorder = this.deps.recorder as Partial<Recorder>
    if (typeof recorder.read !== 'function' || typeof recorder.removeListener !== 'function') return
    const tag = session.id.slice(0, 8)
    let target: Promise<{
      resolved: ResolvedStt
      prompt?: string
      keyterms: string[]
      smart: boolean
      context: FormatContext
    }> | null = null
    const formats: Promise<FormatOutcome | 'empty' | null>[] = []
    session.streamFormats = formats
    const resolveTarget = (): typeof target =>
      (target ??= (async () => {
        const w = await session.windowInfo
        const style = resolveStyle(s.formatting, s.formatting.appRules, classifyApp(w.app, w.title))
        const resolved = await this.deps.inference.stt({
          speed: effectiveSpeed(s.stt.speed, style.rule)
        })
        if (resolved.provider !== MURMUR_PROVIDER) throw new Error('streaming is for Murmur only')
        // Open the connection to Murmur's gateway now, so the release does not pay for it.
        // Two at once, as Android warms its speech and formatting clients: the release's tail and
        // its formatting (or a piece and the tail) then each find an open connection.
        if (resolved.source === 'murmur')
          for (let i = 0; i < 2; i++)
            void prewarmGateway(resolved.cfg.baseUrl, resolved.cfg.apiKey).catch(() => undefined)
        const app = classifyApp(w.app, w.title)
        const speed = effectiveSpeed(s.stt.speed, style.rule)
        const smart = formattingModeAt(style.mode, speed) === 'smart'
        const context = this.formatContext(s, style, app, w.precedingText)
        if (smart && session.mode !== 'command' && layoutPossible(app.category, style.layout))
          session.streamLayout = new RollingLayout(
            app.category,
            (text) => this.layout(text, app.category, tag, style.layout),
            (parts, continues) => joinFormatted(parts, continues).text,
            undefined,
            style.layout
          )
        const prompt = s.stt.useDictionaryPrompt
          ? buildSttPrompt(
              s.dictionary,
              s.snippets.map((x) => x.trigger)
            )
          : undefined
        return { resolved, prompt, keyterms: s.dictionary.map((d) => d.word), smart, context }
      })())
    const pieceTexts: Promise<string>[] = []
    const partialTexts: string[] = []
    const transcribePiece = async (pcm: Int16Array, index: number): Promise<string> => {
      // Registered before the first await, so the session sees every piece's slot at release.
      let settle: (v: Promise<FormatOutcome | 'empty' | null> | 'empty' | null) => void = () =>
        undefined
      formats[index] = new Promise((r) => (settle = r))
      formats[index].then(
        (v) => session.streamLayout?.settle(index, v, partialTexts[index] ?? ''),
        () => session.streamLayout?.settle(index, null, '')
      )
      const own = transcribeOnly(pcm, index)
      own.catch(() => undefined)
      pieceTexts[index] = own
      try {
        const text = await own
        partialTexts[index] = text
        this.deps.partials?.save({
          id: session.id,
          createdAt: session.startedAt,
          mode: session.mode,
          texts: Array.from(partialTexts, (t) => t ?? null)
        })
        // The piece continues the one before it: the formatter sees that text as what precedes
        // the cursor, so a sentence the cut split is not capitalized or closed as if complete.
        const before = index > 0 ? await pieceTexts[index - 1].catch(() => '') : ''
        settle(
          text ? this.speculateFormat(text, await resolveTarget()!, tag, index, before) : 'empty'
        )
        return text
      } catch (err) {
        settle(null)
        throw err
      }
    }
    const transcribeOnly = async (pcm: Int16Array, index: number): Promise<string> => {
      const t = (await resolveTarget())!
      const threshold = adaptiveThreshold(pcm, SAMPLE_RATE, s.audio.silenceThresholdDb)
      const a = analyze(pcm, { sampleRate: SAMPLE_RATE, thresholdDb: threshold })
      if (!a.hasSpeech) return ''
      const started = performance.now()
      // The end of the piece before, when it has arrived, closes the prompt: Whisper reads the
      // prompt as the text just before this audio, so a sentence the cut split carries on instead
      // of being opened again with a capital (real speech: false sentence breaks 9 -> 7, the same
      // words). Never waited for: a piece whose neighbour is still out goes with the plain prompt.
      const carry = index > 0 ? seamContext(partialTexts[index - 1] ?? '') : ''
      const out = await transcribeComplete(
        (wav, p) => this.transcribeWithFallback(wav, p, t.keyterms, t.resolved, 'background'),
        {
          pcm,
          sampleRate: SAMPLE_RATE,
          speechEndSec: a.lastVoicedMs / 1000,
          thresholdDb: threshold,
          prompt: t.prompt && carry ? `${t.prompt} ${carry}` : t.prompt,
          tailPrompt: t.prompt ? STT_BASE_PROMPT : undefined,
          log: (m) => log.warn(`session ${tag} piece ${index}: ${m}`)
        }
      )
      log.info(
        `session ${tag}: piece ${index} (${(pcm.length / SAMPLE_RATE).toFixed(1)} s) transcribed in ${Math.round(performance.now() - started)} ms while recording`
      )
      return out.text.trim()
    }
    // The stretch after the last piece, up to its latest pause, so release only waits for the
    // words after that pause.
    const speculateTail = async (pcm: Int16Array): Promise<TailSpec> => {
      const n = pieceTexts.length
      const text = await transcribeOnly(pcm, n)
      const before = n > 0 ? await pieceTexts[n - 1].catch(() => '') : ''
      // A short dictation (no pieces yet) is not formatted while speaking: the release formats its
      // whole text about as quickly, and each format here is a call on the shared pool (Android).
      const format: Promise<FormatOutcome | 'empty' | null> =
        n === 0
          ? Promise.resolve(null)
          : text
            ? this.speculateFormat(text, (await resolveTarget())!, tag, n, before)
            : Promise.resolve('empty')
      format.catch(() => undefined)
      return { text, format }
    }
    session.stream = new ChunkStreamer<TailSpec>(
      (from) => this.deps.recorder.read(session.id, from),
      transcribePiece,
      SAMPLE_RATE,
      s.audio.silenceThresholdDb,
      DEFAULT_CHUNK_PLAN,
      // MURMUR_TAIL_SPECULATION=0 turns it off (diagnostics, and tests of the plain pipeline).
      process.env.MURMUR_TAIL_SPECULATION === '0' ? undefined : speculateTail
    )
    // Open the connection to the gateway (and warm its grant) as soon as the user starts talking,
    // as Android does, not only once a long dictation cuts its first piece: a short dictation
    // otherwise paid the handshake on its release.
    void resolveTarget()?.catch(() => undefined)
    session.streamListener = (id, samples) => {
      if (id === session.id) session.stream?.onSamples(samples)
    }
    this.deps.recorder.on('chunk', session.streamListener)
  }

  /**
   * Precision mode: format a piece on the gateway while the user keeps talking, with the same
   * engine and context the whole dictation would get. Null (format the whole text at release, as
   * before) when the mode skips the model, the formatter is not Murmur's, or the call fails.
   */
  private async speculateFormat(
    text: string,
    t: { smart: boolean; context: FormatContext },
    tag: string,
    index: number,
    before = ''
  ): Promise<FormatOutcome | null> {
    if (!t.smart) return null
    try {
      const formatter = await this.deps.inference.formatter()
      if (formatter.source !== 'murmur') return null
      const started = performance.now()
      const out = await formatter.format(
        {
          transcript: text,
          mode: 'smart',
          context: pieceContext(t.context, before)
        },
        { tier: 'background' }
      )
      log.info(
        `session ${tag}: piece ${index} formatted in ${Math.round(performance.now() - started)} ms while recording`
      )
      if (out.status.outcome === 'failed') return null
      return { ...out, text: stripEcho(out.text, seamContext(before)) }
    } catch {
      return null
    }
  }

  private stopStreaming(session: ActiveSession): StreamedPrefix | undefined {
    if (session.streamListener) this.deps.recorder.removeListener('chunk', session.streamListener)
    session.streamListener = undefined
    const stream = session.stream
    session.stream = undefined
    const formats = session.streamFormats ?? []
    session.streamFormats = undefined
    const layout = session.streamLayout
    session.streamLayout = undefined
    const spec = stream?.speculation() ?? undefined
    if (!stream || (stream.piecesSent === 0 && !spec)) return undefined
    for (const f of formats) f.catch(() => undefined)
    // The last pieces are laid out too if their answer can still beat the tail's; never waited for.
    layout?.flush()
    return { ...stream.finish(), formats, spec, layout }
  }

  private clearTimers(session: ActiveSession): void {
    if (session.elapsedTimer) clearInterval(session.elapsedTimer)
    if (session.maxTimer) clearTimeout(session.maxTimer)
    session.elapsedTimer = null
    session.maxTimer = null
  }

  // ---- pipeline -----------------------------------------------------------------------------

  private async process(
    job: ProcessJob,
    pcm: Int16Array,
    stopAt: number,
    s: Settings,
    streamed?: StreamedPrefix
  ): Promise<ProcessOutcome> {
    const timings: StageTimings = {
      recordMs: Math.round((pcm.length / SAMPLE_RATE) * 1000),
      vadMs: 0,
      sttMs: 0,
      formatMs: 0,
      llmMs: 0,
      injectMs: 0,
      totalMs: 0
    }
    const windowInfo = await job.windowInfo
    const app: AppContext = classifyApp(windowInfo.app, windowInfo.title)
    const notice = (message: string): ProcessOutcome => {
      this.showNotice(message)
      return { ok: false, error: message, recorded: false }
    }
    // A refusal on a plan limit is still a failure the recording survives: the entry and the pill
    // carry the limit so the user learns what ran out, when it comes back, and what else they can
    // do, with Retry right there for when it has. A Murmur provider that is down is explained the
    // same calm way, with Retry for when it is back.
    const failure = async (
      raw: string,
      resolved: ResolvedStt | null,
      err: unknown
    ): Promise<ProcessOutcome> => {
      await job.stored
      const error = friendlyError(err)
      const limit = planLimitOf(err)
      // A Convex outage is not a speech outage. The words stay on this device and sync later.
      const convexOnly = /convex|worker\/grant/i.test(error)
      const service = convexOnly ? undefined : serviceNoticeOf(err)
      log.warn(
        `session ${job.id.slice(0, 8)} failed${limit ? ` on plan limit ${limit.limit}` : ''}${service ? ` (Murmur ${service.service} service unavailable: ${service.reason})` : ''}: ${error}`
      )
      this.recordFailure(job, raw, app, timings, resolved, error)
      const shown = convexOnly ? 'Kept on this device. It will sync when the account service is back.' : error
      this.showError(shown, job.recording ? job.id : undefined, limit, service)
      return { ok: false, error: shown, recorded: true }
    }

    // 1. VAD
    let t = performance.now()
    let audio = pcm
    if (pcm.length < SAMPLE_RATE * 0.15) return notice('Too short')
    // One pass over the audio for its frame levels; the threshold, speech and trim share it.
    const levels = frameLevelsDb(pcm, SAMPLE_RATE)
    const threshold = adaptiveThreshold(pcm, SAMPLE_RATE, s.audio.silenceThresholdDb, levels)
    const analysis = analyze(pcm, { sampleRate: SAMPLE_RATE, thresholdDb: threshold, levels })
    if (s.audio.skipIfSilent && !analysis.hasSpeech) {
      timings.vadMs = Math.round(performance.now() - t)

      log.info(
        `session ${job.id.slice(0, 8)}: no speech (peak ${analysis.peakDb.toFixed(1)} dB, threshold ${threshold.toFixed(1)} dB)`
      )
      return notice('No speech detected')
    }
    // Where the speech ends in the audio we send: the transcript has to reach this far.
    let speechEndSec = analysis.lastVoicedMs / 1000
    if (s.audio.trimSilence) {
      const trimmed = trimSilence(pcm, {
        sampleRate: SAMPLE_RATE,
        thresholdDb: threshold,
        levels,
        paddingMs: 300
      })
      audio = trimmed.pcm
      speechEndSec = (analysis.lastVoicedMs - trimmed.trimmedStartMs) / 1000
    }
    timings.vadMs = Math.round(performance.now() - t)

    // The destination's style is settled before the speech request: a per-app rule may pick the
    // speed, which the speech model is asked for and which decides whether the formatting model runs.
    const style = resolveStyle(s.formatting, s.formatting.appRules, app)
    const speed = effectiveSpeed(s.stt.speed, style.rule)

    // 2. STT
    t = performance.now()
    const tag = job.id.slice(0, 8)
    let resolved: ResolvedStt
    try {
      resolved = await this.deps.inference.stt({ speed })
    } catch (err) {
      timings.sttMs = Math.round(performance.now() - t)
      return failure('', null, err)
    }
    const prompt = s.stt.useDictionaryPrompt
      ? buildSttPrompt(
          s.dictionary,
          s.snippets.map((x) => x.trigger)
        )
      : undefined
    const keyterms = s.dictionary.map((d) => d.word)
    let stt: StreamedStt
    // The tail formatted on the gateway in the same call as its speech: [text it formatted, result].
    let preformatted: [string, FormatOutcome] | undefined
    const smartRelease =
      job.mode !== 'command' &&
      style.mode !== 'off' &&
      formattingModeAt(style.mode, speed) === 'smart' &&
      this.deps.inference.routing?.().llm === 'murmur' &&
      resolved.source === 'murmur'
    const run = (
      clip: Int16Array,
      endSec: number,
      first?: TranscribeOutput
    ): Promise<CompleteResult> =>
      transcribeComplete((wav, p) => this.transcribeWithFallback(wav, p, keyterms, resolved), {
        first,
        pcm: clip,
        sampleRate: SAMPLE_RATE,
        speechEndSec: endSec,
        thresholdDb: threshold,
        prompt,
        // Resumed tails keep the style hint but never the vocabulary: a prompt that ends with a
        // term the speaker says next is exactly what makes Whisper stop early.
        tailPrompt: prompt ? STT_BASE_PROMPT : undefined,
        log: (m) => log.warn(`session ${tag}: ${m}`)
      })
    // The whole recording at once, for a dictation with no streamed pieces, one whose pieces
    // failed, and Retry. A long one goes up in pieces cut at pauses, never as one request (the
    // gateway refuses clips over 600 s, and one huge request is the slowest way to get it back).
    const runWhole = async (): Promise<CompleteResult> => {
      if (audio.length / SAMPLE_RATE <= LONG_CLIP_SEC) return run(audio, speechEndSec)
      const started = performance.now()
      const texts = await transcribeInPieces(
        audio,
        SAMPLE_RATE,
        s.audio.silenceThresholdDb,
        (clip) => run(clip, clip.length / SAMPLE_RATE).then((r) => r.text)
      )
      const joined = joinPieces(texts)
      log.info(
        `session ${tag}: ${(audio.length / SAMPLE_RATE).toFixed(0)} s transcribed in ${texts.length} piece(s); seams: ${joined.joined} joined, ${joined.deduped} word(s) deduped`
      )
      return {
        text: joined.text,
        latencyMs: Math.round(performance.now() - started),
        resumed: 0,
        recoveredSec: 0,
        coverage: { transcribedSec: null, missingSec: 0, truncated: false }
      } as CompleteResult
    }
    try {
      // One call for the tail when the speculation before it is formatted already: speech, then
      // formatting of its last sentence + the tail, on the gateway.
      const runTail = async (clip: Int16Array, endSec: number): Promise<CompleteResult> => {
        const plan = smartRelease && streamed ? await releasePlan(streamed) : null
        if (plan) {
          try {
            const answer = await dictateRelease(
              { wav: encodeWavPcm16(clip, SAMPLE_RATE), prompt },
              resolved.cfg,
              plan.prefix,
              {
                ...plan.format,
                context: pieceContext(this.formatContext(s, style, app), plan.before, true)
              }
            )
            if (answer) {
              log.info(
                `session ${tag}: tail in one call, ${answer.stt.latencyMs} ms${answer.rules ? ' (short tail, rules)' : ''}`
              )
              // The same check as every other speech request: a transcript that stopped before
              // the speech did (the vocabulary prompt's early stop) is resumed from where it
              // stopped, and its text is formatted here instead of the gateway's answer.
              const stt = stripPromptEcho(answer.stt.text, prompt)
              const done = await run(clip, endSec, { ...answer.stt, text: stt })
              if (!done.resumed && done.text === stt && answer.format)
                preformatted = [answer.transcript, answer.format as FormatOutcome]
              return done
            }
          } catch (err) {
            log.warn(`session ${tag}: one-call release failed; using two calls`, err)
          }
        }
        return run(clip, endSec)
      }
      stt = streamed
        ? await this.withStreamedPrefix(
            streamed,
            pcm,
            threshold,
            runTail,
            tag,
            runWhole,
            s.audio.silenceThresholdDb,
            // A piece sent again is plain speech: never the tail's one-call release.
            (clip, endSec) => run(clip, endSec)
          )
        : await runWhole()
      // One answer for the whole (trimmed) clip: its timings line up with `audio`.
      if (!streamed && audio.length / SAMPLE_RATE <= LONG_CLIP_SEC)
        stt = dropUnspokenEnding(stt, audio, tag)
      // An ending that repeats stock filler is often made up over real speech: the whole clip is
      // transcribed once more, and the second answer is kept when it does not look made up.
      if (suspectTail(stt.text) && audio.length / SAMPLE_RATE <= LONG_CLIP_SEC) {
        log.warn(`session ${tag}: transcript ending looks made up; transcribing again`)
        const again = await run(audio, speechEndSec).catch(() => null)
        if (again?.text.trim() && !suspectTail(again.text)) stt = again
      }
    } catch (err) {
      timings.sttMs = Math.round(performance.now() - t)
      return failure('', resolved, err)
    }
    timings.sttMs = Math.round(performance.now() - t)
    if (stt.speed && stt.speed.used !== stt.speed.requested)
      log.info(
        `session ${tag}: asked for ${stt.speed.requested} speech, ${speedLogNote(stt.speed)}`
      )
    if (stt.resumed)
      log.info(
        `session ${tag}: transcript recovered ${stt.recoveredSec.toFixed(1)}s of speech in ${stt.resumed} extra request(s)`
      )
    else if (stt.coverage.truncated)
      log.warn(
        `session ${tag}: transcript still looks short (${stt.coverage.reason}); inserting what came back`
      )
    const raw = stt.text.trim()
    if (
      !raw ||
      (stt.noSpeechProb !== undefined && stt.noSpeechProb > 0.85 && countWords(raw) <= 2) ||
      isSilentStockPhrase(raw, analysis.speechMs, stt.noSpeechProb)
    ) {
      return notice('Nothing heard')
    }

    // 3. Text
    let finalText = ''
    let stages: string[] = []
    let llmUsed = false
    let llmStatus: LlmStatus | undefined
    let pressEnter = false
    let replaceSelection = false
    let selectionRestore: (() => void) | null = null
    /** The text goes in, but the formatting model was paused or refused on a plan limit. */
    let softLimit: LimitNotice | undefined

    if (job.mode === 'command') {
      // Wait for the user to physically release the chord FIRST (hook still live so the key-ups
      // land), then suppress the hook and copy the selection so our Ctrl+C is not seen as input.
      await this.deps.hook.waitForKeysUp(1500)
      this.deps.hook.beginSynthetic()
      const sel = await readSelection().catch(() => ({ text: '', restore: () => undefined }))
      this.deps.hook.endSynthetic()
      selectionRestore = sel.restore
      if (!sel.text.trim()) {
        sel.restore()
        return failure(raw, resolved, 'Select some text first, then hold the command key')
      }
      t = performance.now()
      let llm: LlmConfig
      try {
        llm = (await this.deps.inference.llm()).cfg
      } catch (err) {
        sel.restore()
        return failure(raw, resolved, err)
      }
      if (!llm.baseUrl || !llm.model) {
        sel.restore()
        return failure(raw, resolved, 'Command mode needs a formatting model (Style settings)')
      }
      try {
        const res = await this.deps.inference.complete(
          llm,
          buildCommandMessages({
            selection: sel.text,
            instruction: raw,
            category: app.category,
            dictionary: s.dictionary,
            language: s.stt.language
          }),
          {
            maxTokens: Math.min(4096, Math.max(1024, countWords(sel.text) * 4 + 512))
          }
        )
        timings.llmMs = Math.round(performance.now() - t)
        const edited = cleanModelOutput(res.text, sel.text)
        if (!edited) throw new SttError('The model returned nothing', 'unknown')
        finalText = edited
        stages = ['command']
        llmUsed = true
        llmStatus = { outcome: 'used', attempts: 1 }
        replaceSelection = true
      } catch (err) {
        timings.llmMs = Math.round(performance.now() - t)
        sel.restore()
        return failure(raw, resolved, err)
      }
    } else if (style.mode === 'off') {
      finalText = raw + (style.trailingSpace ? ' ' : '')
    } else {
      t = performance.now()
      // Fast is the quick path: the speech model's text gets the rule-based Light cleanup and goes
      // in, the formatting model is never asked, and History says that is why.
      const mode = formattingModeAt(style.mode, speed)
      const input: FormatInput = {
        transcript: raw,
        mode,
        context: this.formatContext(s, style, app, windowInfo.precedingText)
      }
      let formatted: FormatOutcome
      if (mode !== 'smart') {
        formatted = await formatTranscript(input, null)
        if (mode !== style.mode)
          formatted.status = { outcome: 'skipped', detail: FAST_SKIP_DETAIL, attempts: 0 }
      } else {
        // A formatting model that cannot be reached (signed out of Murmur, no token, gateway
        // down) or refused on a plan limit is not an error for the dictation: the rule-based text
        // goes in, and History says why. A Murmur instance past the fair-use cap answers with the
        // rule-based text itself and says which limit paused the model.
        try {
          const formatter = await this.deps.inference.formatter()
          formatted =
            (await this.formatWithSpeculation(
              formatter,
              input,
              streamed,
              preformatted,
              stt,
              job.id.slice(0, 8)
            )) ?? (await formatLong(formatter, input))
          softLimit = formatted.limit
        } catch (err) {
          formatted = await formatTranscript(input, null)
          formatted.status = { outcome: 'failed', detail: friendlyError(err), attempts: 0 }
          softLimit = planLimitOf(err)
        }
      }
      // A long dictation into a document, email or notes gets paragraphs and lists, laid out from
      // the model's plan without changing a word (the formatting prompt never adds paragraphs).
      // A streamed dictation was laid out while it was spoken; it never waits for one here.
      if (
        mode === 'smart' &&
        !streamed &&
        // A formatter that just failed is not asked again for the layout.
        formatted.status.outcome !== 'failed' &&
        !(formatted as LaidOut).laidOut &&
        wantsLayout(formatted.text, app.category, style.layout)
      ) {
        const laid = await this.layout(
          formatted.text,
          app.category,
          job.id.slice(0, 8),
          style.layout
        )
        formatted = {
          ...formatted,
          llmMs: formatted.llmMs + laid.llmMs,
          ...(laid.outcome === 'used'
            ? { text: evenParagraphs(laid.text, stt.text), stages: [...formatted.stages, 'layout'] }
            : {})
        }
      }
      const finished = finish(formatted.text, {
        category: app.category,
        dictionary: s.dictionary,
        trailingSpace: style.trailingSpace,
        snippets: s.snippets,
        snippetContext: { now: new Date() },
        casing: style.casing,
        precedingText: windowInfo.precedingText
      })
      timings.llmMs = formatted.llmMs
      timings.formatMs = Math.max(0, Math.round(performance.now() - t) - formatted.llmMs)
      pressEnter = formatted.pressEnter
      finalText = finished.text
      stages = [...formatted.stages, ...finished.stages]
      llmStatus = formatted.status
      llmUsed = formatted.status.outcome === 'used'
      if (formatted.status.outcome === 'rejected')
        log.warn(
          `model output rejected after ${formatted.status.attempts} attempt(s) (${formatted.status.detail}); using rule-based text`
        )
      else if (formatted.status.outcome === 'failed')
        log.warn(`model formatting failed, using rule-based text: ${formatted.status.detail}`)
      else if (formatted.status.retriedAfter)
        log.info(
          `model answer used after a strict retry (first attempt: ${formatted.status.retriedAfter})`
        )
    }

    if (!finalText.trim()) {
      selectionRestore?.()
      return notice('Nothing to insert')
    }
    const wordCount = countWords(finalText)

    // 4. Inject (serialized), or only copy when the text has nowhere to go right now.
    if (job.abandoned) {
      log.warn(`session ${job.id.slice(0, 8)}: finished after its deadline; not inserting`)
      return { ok: false, error: RELEASE_TIMEOUT_MESSAGE, recorded: true }
    }
    t = performance.now()
    const appName = windowInfo.app
    const ephemeris = ephemerisPayload(s.ephemeris, job, finalText, timings.recordMs, appName)
    let sentToEphemeris = false
    let injectResult: InjectResult
    if (job.ephemerisNote && ephemeris) {
      // A note is sent instead of typed; if Ephemeris cannot take it, it is copied so it is not lost.
      sentToEphemeris = await sendToEphemeris(s, ephemeris, fetch, ephemerisLog)
      injectResult = sentToEphemeris
        ? { ok: true, method: 'clipboard', ms: 0 }
        : await this.enqueueInject(finalText, false, s, false, 'clipboard')
    } else {
      // Every dictation also goes to Ephemeris in `all` mode. Fire-and-forget: insertion never
      // waits on it, and it never throws.
      if (ephemeris && s.ephemeris.mode === 'all')
        void sendToEphemeris(s, ephemeris, fetch, ephemerisLog)
      injectResult = job.inject
        ? await this.enqueueInject(finalText, pressEnter, s, replaceSelection)
        : await this.enqueueInject(finalText, false, s, false, 'clipboard')
    }
    timings.injectMs = Math.round(performance.now() - t)
    timings.totalMs = Math.round(performance.now() - stopAt)
    if (selectionRestore)
      setTimeout(selectionRestore, Math.max(300, s.injection.restoreClipboardDelayMs))

    // The audio stays with a successful dictation only if the user wants recordings kept.
    await job.stored
    const recording = s.audio.keepRecordings ? job.recording : undefined
    if (job.recording && !recording) this.deps.recordings.delete(job.recording)
    const entry: HistoryEntry = {
      id: job.id,
      createdAt: job.previous?.createdAt ?? Date.now(),
      mode: job.mode,
      rawText: raw,
      finalText: finalText.trimEnd(),
      wordCount,
      speechMs: timings.recordMs,
      appName: windowInfo.app || windowInfo.title || undefined,
      provider: resolved.provider,
      model: resolved.cfg.model,
      speed,
      sttSpeed: stt.speed,
      injected: injectResult.ok && injectResult.method !== 'clipboard' && !sentToEphemeris,
      injectionMethod: sentToEphemeris ? 'ephemeris' : injectResult.method,
      llmUsed,
      llm: llmStatus,
      stages: stt.resumed ? ['stt-resumed', ...stages] : stages,
      timings,
      error: injectResult.ok ? undefined : injectResult.error,
      recording,
      attempts: job.attempts > 1 ? job.attempts : undefined
    }
    if (job.previous) this.deps.history.replace(entry)
    else this.deps.history.add(entry)
    this.updateStats(entry)
    log.info(
      `session ${job.id.slice(0, 8)} done: ${wordCount} words, stt=${timings.sttMs}ms llm=${timings.llmMs}ms inject=${timings.injectMs}ms total=${timings.totalMs}ms via ${injectResult.method}${llmUsed ? ' (smart)' : llmStatus?.outcome === 'skipped-clean' ? ' (clean, no model)' : llmStatus?.detail === FAST_SKIP_DETAIL ? ' (fast, no model)' : ''} speed=${stt.speed ? speedLogNote(stt.speed) : speed}${job.attempts > 1 ? ` (attempt ${job.attempts})` : ''}`
    )
    if (injectResult.ok) {
      this.deps.overlay.setState({
        phase: 'success',
        message: sentToEphemeris
          ? 'Sent to Ephemeris'
          : job.ephemerisNote
            ? 'Ephemeris unreachable — copied to clipboard'
            : !job.inject
              ? 'Transcribed — copied to clipboard'
              : injectResult.method === 'clipboard'
                ? 'Copied — press Ctrl+V'
                : undefined,
        limit: softLimit
      })
    } else {
      this.showError(`Copied to clipboard. ${injectResult.error ?? 'Could not insert text'}`)
    }
    this.emit('entry', entry)
    return { ok: true, entry }
  }

  /**
   * One transcription request with the two recoveries that make sense for it: a Murmur session
   * token the gateway no longer accepts is refreshed once (`resolved.cfg` is updated so the next
   * resume round uses it too), and a user's own model that errors falls back to their fallback model.
   */
  /**
   * The rest of a streamed dictation: only the audio after the pieces is sent now, alongside
   * waiting for the pieces. If any piece failed, the whole clip is transcribed as before.
   */
  private async withStreamedPrefix(
    streamed: StreamedPrefix,
    pcm: Int16Array,
    threshold: number,
    run: (clip: Int16Array, endSec: number) => Promise<CompleteResult>,
    tag: string,
    whole: () => Promise<CompleteResult>,
    configuredDb = -48,
    runPiece: (clip: Int16Array, endSec: number) => Promise<CompleteResult> = run
  ): Promise<StreamedStt> {
    const sendFrom = (
      from: number
    ): {
      rest: Int16Array
      a: ReturnType<typeof analyze>
      tail: Promise<CompleteResult | null>
      clip: Int16Array
    } => {
      const rest = pcm.subarray(Math.min(from, pcm.length))
      // The tail's own noise floor, never stricter than the session's: a soft last phrase after a
      // loud dictation must not be judged silent and skipped.
      const tailDb = Math.min(threshold, adaptiveThreshold(rest, SAMPLE_RATE, configuredDb))
      const a = analyze(rest, { sampleRate: SAMPLE_RATE, thresholdDb: tailDb })
      let tail: Promise<CompleteResult | null> = Promise.resolve(null)
      let clip = rest
      if (a.hasSpeech) {
        const trimmed = trimSilence(rest, {
          sampleRate: SAMPLE_RATE,
          thresholdDb: tailDb,
          paddingMs: 300
        })
        clip = trimmed.pcm
        tail = run(clip, (a.lastVoicedMs - trimmed.trimmedStartMs) / 1000)
      }
      tail.catch(() => undefined)
      return { rest, a, tail, clip }
    }
    // With a speculation, only the audio after its pause is sent now; if it failed, the whole
    // stretch after the pieces is sent as before (Android DictationController.process).
    // A speculation whose speech is still running at release is dropped, not waited for: the tail
    // was sent only after it came back, which put the background-tier request on the critical path.
    // Unless nothing was said after it: then it covers the whole dictation, and sending the same
    // audio again would take as long as letting it finish (a stop in a pause, the usual case).
    const t0 = Date.now()
    let specUsable = false
    let spec: TailSpec | undefined
    // Judged like the tail itself (sendFrom): a soft last word after a loud dictation still counts.
    const afterSpec = streamed.spec
      ? pcm.subarray(Math.min(Math.max(0, streamed.spec.samples), pcm.length))
      : null
    const quietAfterSpec =
      !!afterSpec &&
      analyze(afterSpec, {
        sampleRate: SAMPLE_RATE,
        thresholdDb: Math.min(threshold, adaptiveThreshold(afterSpec, SAMPLE_RATE, configuredDb))
      }).speechMs < QUIET_AFTER_SPEC_MS
    if (streamed.spec) {
      const specResult = streamed.spec.result
      if (streamed.samples === 0 && !quietAfterSpec) {
        // A short dictation that went on after its speculation is sent whole, as before.
        log.info(`session ${tag}: speech went on after the last pause; sending the whole recording`)
      } else if (streamed.samples === 0) {
        // Stopped in the pause the speculation was cut in, its speech maybe still running: the
        // whole recording goes up at release priority at once, and whichever comes back first is
        // used, so a slow background request never holds the release.
        const PENDING = Symbol('pending')
        const done = await Promise.race([
          specResult.then(
            (r) => r,
            () => null
          ),
          new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), 0))
        ])
        if (done !== PENDING && done !== null) {
          spec = done
          specUsable = true
        } else if (done === PENDING) {
          const fresh = whole()
          fresh.catch(() => undefined)
          type Winner =
            | { kind: 'spec'; v: TailSpec | null }
            | { kind: 'fresh'; v: CompleteResult | null; err?: unknown }
          const first: Winner = await Promise.race([
            specResult.then(
              (v): Winner => ({ kind: 'spec', v }),
              (): Winner => ({ kind: 'spec', v: null })
            ),
            fresh.then(
              (v): Winner => ({ kind: 'fresh', v }),
              (err): Winner => ({ kind: 'fresh', v: null, err })
            )
          ])
          if (first.kind === 'spec' && first.v) {
            spec = first.v
            specUsable = true
            log.info(
              `session ${tag}: release race: the speculation came back first (${Date.now() - t0} ms)`
            )
          } else if (first.kind === 'fresh' && first.v) {
            log.info(
              `session ${tag}: release race: the whole recording came back first (${Date.now() - t0} ms)`
            )
            return first.v
          } else if (first.kind === 'spec') {
            return fresh // the speculation failed: the whole recording decides
          } else {
            // The whole recording failed first: the speculation decides.
            const v = await specResult.catch(() => null)
            if (!v) return fresh
            spec = v
            specUsable = true
          }
        }
      } else {
        const PENDING = Symbol('pending')
        const ready = await Promise.race([
          specResult.then(
            (r) => r,
            () => null
          ),
          new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), SPEC_RELEASE_GRACE_MS))
        ])
        if (ready && ready !== PENDING) {
          spec = ready
          specUsable = true
        }
      }
      log.info(
        `session ${tag}: release: spec ${specUsable ? 'used' : 'dropped'} after ${Date.now() - t0} ms${specUsable && quietAfterSpec ? ' (nothing said after it)' : ''}`
      )
      if (!specUsable && streamed.samples === 0) return whole()
    }
    // Nothing said after the speculation: it is the whole text, and no tail goes up.
    const sent =
      specUsable && quietAfterSpec
        ? {
            rest: new Int16Array(0),
            a: analyze(new Int16Array(0), { sampleRate: SAMPLE_RATE, thresholdDb: threshold }),
            tail: Promise.resolve(null),
            clip: new Int16Array(0)
          }
        : sendFrom(specUsable && streamed.spec ? streamed.spec.samples : streamed.samples)
    // Everything streamed shares one wait; past it the whole dictation goes up instead.
    const streamDeadline = Date.now() + STREAM_WAIT_MS
    const left = (): number => Math.max(1, streamDeadline - Date.now())
    const tSpec = Date.now()
    const { rest, a, tail, clip } = sent
    let texts: string[]
    try {
      texts = await this.settlePieces(streamed, pcm, threshold, runPiece, left, tag)
    } catch (err) {
      log.warn(
        `session ${tag}: a streamed piece failed twice; transcribing the whole dictation`,
        err
      )
      return whole()
    }
    let last: CompleteResult | null
    try {
      last = await within(tail, left() + 10_000)
    } catch (err) {
      log.warn(
        `session ${tag}: the tail did not come back in time; transcribing the whole dictation`,
        err
      )
      return whole()
    }
    const tTail = Date.now()
    log.info(
      `session ${tag}: release waits: spec ${tSpec - t0} ms${streamed.spec ? (specUsable ? ' (used)' : ' (dropped)') : ''}, pieces+tail ${tTail - tSpec} ms`
    )
    // A stock phrase ("Thank you.") is dropped only on audio evidence: the tail held (almost) no
    // voiced audio, or the model rated it as silence. Never on the text alone.
    if (last && isSilentStockPhrase(last.text, a.speechMs, last.noSpeechProb)) {
      log.info(`session ${tag}: dropped a stock phrase from a quiet tail (${a.speechMs} ms voiced)`)
      last = { ...last, text: '' }
    }
    if (last) last = dropUnspokenEnding(last, clip, tag)
    const seams = joinPieces([...texts, spec?.text ?? '', last?.text ?? ''])
    const text = seams.text
    log.info(
      `session ${tag}: ${texts.length} piece(s) sent while recording${spec ? ' + tail speculation' : ''}; ${(rest.length / SAMPLE_RATE).toFixed(1)} s sent at release; seams: ${seams.joined} joined, ${seams.deduped} word(s) deduped`
    )
    return {
      ...(last ?? { latencyMs: 0, resumed: 0, recoveredSec: 0 }),
      text,
      // The pieces carry their own timings; spans of the tail alone would mislead coverage checks.
      spans: undefined,
      coverage: last?.coverage ?? { transcribedSec: null, missingSec: 0, truncated: false },
      streamed: { texts, tail: last?.text?.trim() ?? '', spec }
    } as StreamedStt
  }

  /**
   * A streamed precision dictation whose pieces were all formatted while it was spoken: only the
   * tail is formatted now, and the parts are joined. Null to format the whole text as before.
   */
  private async formatWithSpeculation(
    formatter: Formatter,
    input: FormatInput,
    streamed: StreamedPrefix | undefined,
    preformatted: [string, FormatOutcome] | undefined,
    stt: StreamedStt,
    tag: string
  ): Promise<FormatOutcome | null> {
    if (!streamed || !stt.streamed || formatter.source !== 'murmur') return null
    if (streamed.formats.length !== stt.streamed.texts.length) return null
    // A short dictation: its speculation is not formatted while speaking (see speculateTail), so
    // the whole text is formatted at release, as on Android.
    if (stt.streamed.texts.length === 0) return null
    const formatDeadline = Date.now() + FORMAT_WAIT_MS
    const formatLeft = (): number => Math.max(1, formatDeadline - Date.now())
    const tail = stt.streamed.tail
    const lastPiece = stt.streamed.texts[stt.streamed.texts.length - 1] ?? ''
    // A tail speculation already formatted: its last sentence is formatted again with the words
    // that followed, so the model sees that sentence whole; the rest of it stands.
    let specHead: FormatOutcome | null = null
    let tailInput = tail
    let tailBefore = lastPiece
    let specUnformatted = false
    if (stt.streamed.spec) {
      const f = await within(stt.streamed.spec.format, formatLeft()).catch(() => null)
      if (f === null) {
        // Its background format is not back: it is formatted now with the tail, which is far
        // less than formatting the whole dictation again.
        log.info(
          `session ${tag}: the speculation was not formatted in time; formatting it with the tail`
        )
        tailInput = joinSeam(stt.streamed.spec.text, tail).text
        specUnformatted = true
      } else if (f !== 'empty') {
        const at = lastSentenceStart(f.text)
        const head = f.text.slice(0, at).trim()
        const lastSentence = f.text.slice(at)
        if (!tail) specHead = f
        else {
          if (head) specHead = { ...f, text: head }
          tailInput = joinSeam(lastSentence, tail).text
          tailBefore = head || lastPiece
        }
      }
    }
    const tailRequest: FormatInput = {
      ...input,
      transcript: tailInput,
      context: pieceContext(input.context, tailBefore, true)
    }
    const tailFormat = !tailInput
      ? null
      : preformatted && preformatted[0] === tailInput
        ? Promise.resolve(preformatted[1])
        : // A few words after formatted text: rule-based formatting, no model round trip.
          !specUnformatted &&
            countWords(tail) > 0 &&
            countWords(tail) <= SHORT_TAIL_WORDS &&
            (specHead || stt.streamed.texts.length)
          ? formatTranscript(tailRequest, null)
          : formatter.format(tailRequest)
    tailFormat?.catch(() => undefined)
    const pieces = await this.settleFormats(
      formatter,
      input,
      streamed.formats,
      stt.streamed.texts,
      tag
    )
    const parts = pieces.filter((p): p is FormatOutcome => p !== 'empty')
    // What the recognizer heard at each seam, so formatting each piece alone (which gives the next
    // piece a capital) does not close a sentence the speaker never closed.
    const raws = stt.streamed.texts.filter((_, i) => pieces[i] !== 'empty')
    const piecesDone = parts.length
    if (specHead) {
      parts.push(specHead)
      raws.push(stt.streamed.spec?.text ?? '')
    }
    const continues = raws.slice(0, -1).map((raw, k) => rawSeamContinues(raw, raws[k + 1]))
    // The tail after a speculation starts at a sentence start; after the pieces, at the cut.
    if (tailFormat && !specHead) continues.push(rawSeamContinues(raws[raws.length - 1] ?? '', tail))
    if (tailFormat) {
      try {
        let t = await tailFormat
        // The end of the dictation is what the user notices: a formatted tail that dropped or
        // moved its last words is replaced by the rule-based text (local, no round trip).
        if (!endingKept(tailInput, t.text)) {
          log.warn(`session ${tag}: formatted tail lost its ending; using rule-based formatting`)
          t = await formatTranscript(tailRequest, null)
        }
        parts.push({ ...t, text: stripEcho(t.text, seamContext(tailBefore)) })
      } catch {
        return null
      }
    }
    if (!parts.length) return null
    log.info(
      `session ${tag}: ${parts.length - (tailFormat ? 1 : 0)} piece(s) formatted while speaking; tail formatted at release`
    )
    const joined = joinFormatted(parts, continues)
    // The pieces were laid out while the user spoke: the newest answer that has arrived is used,
    // and what was said after it (the last pieces and the tail) joins it as it is. Nothing waits
    // for a layout at release.
    if (!streamed.layout) return joined
    const done: FormatOutcome & LaidOut = { ...joined, laidOut: true }
    const early = streamed.layout.current()
    if (
      early &&
      early.parts <= piecesDone &&
      early.laid.outcome === 'used' &&
      joinFormatted(parts.slice(0, early.parts), continues).text === early.prefix
    ) {
      done.text = joinPieces(
        [early.laid.text, ...parts.slice(early.parts).map((p) => p.text)],
        continues.slice(early.parts - 1)
      ).text
      done.stages = [...joined.stages, 'layout']
      done.llmMs += early.laid.llmMs
    }
    done.text = evenParagraphs(done.text, [...stt.streamed.texts, tail].join(' '))
    return done
  }

  /**
   * The streamed pieces' texts. A piece that failed, or is still out when its grace runs out, is
   * sent again on its own at release priority (raced against the original if that is still out),
   * instead of transcribing the whole dictation again. Throws only when a resend fails too.
   */
  private async settlePieces(
    streamed: StreamedPrefix,
    pcm: Int16Array,
    threshold: number,
    run: (clip: Int16Array, endSec: number) => Promise<CompleteResult>,
    left: () => number,
    tag: string
  ): Promise<string[]> {
    const { pieces, ranges } = streamed
    if (!pieces || !ranges || pieces.length !== ranges.length) return within(streamed.texts, left())
    const PENDING = Symbol('pending')
    const grace = Math.min(left(), PIECE_RESEND_AFTER_MS)
    const deadline = new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), grace))
    const resend = limiter(MAX_RESENDS_IN_FLIGHT)
    let resent = 0
    const texts = await Promise.all(
      pieces.map(async (piece, i) => {
        const first = await Promise.race([piece.catch(() => null), deadline])
        if (typeof first === 'string') return first
        resent++
        const [from, to] = ranges[i]
        const clip = pcm.subarray(Math.max(0, from), Math.min(pcm.length, to))
        const a = analyze(clip, { sampleRate: SAMPLE_RATE, thresholdDb: threshold })
        if (!a.hasSpeech) return ''
        const again = resend(() => run(clip, a.lastVoicedMs / 1000)).then((r) => r.text.trim())
        // The original may still answer first; a failure of one is fine while the other can win.
        if (first === PENDING) return within(firstOf([piece, again]), left() + 10_000)
        return within(again, left() + 10_000)
      })
    )
    if (resent)
      log.info(
        `session ${tag}: ${resent} piece(s) sent again at release instead of the whole dictation`
      )
    return texts
  }

  /**
   * Each piece's formatting from while it was spoken. One that failed, came back unformatted, or
   * is still out when its grace runs out, is formatted again on its own at release priority, with
   * the piece before it as context; the rest stand. A piece the model cannot format gets the
   * rule-based cleanup, never a re-format of the whole dictation.
   */
  private async settleFormats(
    formatter: Formatter,
    input: FormatInput,
    formats: Promise<FormatOutcome | 'empty' | null>[],
    texts: string[],
    tag: string
  ): Promise<Array<FormatOutcome | 'empty'>> {
    const PENDING = Symbol('pending')
    const deadline = new Promise<typeof PENDING>((r) =>
      setTimeout(() => r(PENDING), FORMAT_RESEND_AFTER_MS)
    )
    const run = limiter(MAX_RESENDS_IN_FLIGHT)
    let redone = 0
    const out = await Promise.all(
      formats.map(async (f, i): Promise<FormatOutcome | 'empty'> => {
        const text = texts[i] ?? ''
        if (!text.trim()) return 'empty'
        const first = await Promise.race([f.catch(() => null), deadline])
        // The gateway answers rule-based text when this user's formats were over its cap.
        if (
          first !== null &&
          first !== PENDING &&
          (first === 'empty' || first.status.detail !== 'rate_limited')
        )
          return first
        redone++
        const before = i > 0 ? (texts[i - 1] ?? '') : ''
        const request: FormatInput = {
          ...input,
          transcript: text,
          context: pieceContext(input.context, before)
        }
        const again = run(() => formatter.format(request)).then((r) => {
          if (r.status.outcome === 'failed') throw new Error(r.status.detail ?? 'failed')
          return { ...r, text: stripEcho(r.text, seamContext(before)) }
        })
        const late =
          first === PENDING
            ? f.then((x) => (x === null ? Promise.reject(new Error('unformatted')) : x))
            : null
        try {
          return await within(
            late ? firstOf<FormatOutcome | 'empty'>([late, again]) : again,
            // A stalled formatter gets the shared format wait (as main's release had), then rules.
            FORMAT_WAIT_MS
          )
        } catch {
          const rules = await formatTranscript(request, null)
          return {
            ...rules,
            status: { outcome: 'failed', detail: 'piece not formatted', attempts: 0 }
          }
        }
      })
    )
    if (redone)
      log.info(
        `session ${tag}: ${redone} piece(s) formatted again at release instead of the whole text`
      )
    return out
  }

  /** Paragraphs and lists for a long dictation, within LAYOUT_TIMEOUT_MS; the text as it was otherwise. */
  private async layout(
    text: string,
    category: AppContext['category'],
    tag: string,
    layout?: Layout
  ): Promise<LayoutResult> {
    try {
      const formatter = await this.deps.inference.formatter()
      if (!formatter.layout) return { text, outcome: 'skipped', detail: 'no model', llmMs: 0 }
      const laid = await within(formatter.layout(text, category, layout), LAYOUT_TIMEOUT_MS)
      log.info(
        `session ${tag}: layout ${laid.outcome}${laid.detail ? ` (${laid.detail})` : ''} in ${laid.llmMs} ms`
      )
      return laid
    } catch (err) {
      log.warn(`session ${tag}: layout skipped: ${friendlyError(err)}`)
      return { text, outcome: 'failed', detail: friendlyError(err), llmMs: 0 }
    }
  }

  private async transcribeWithFallback(
    wav: Uint8Array,
    prompt: string | undefined,
    keyterms: string[],
    resolved: ResolvedStt,
    tier?: InferenceTier
  ): Promise<TranscribeOutput> {
    const out = await this.transcribeOnce(wav, prompt, keyterms, resolved, tier)
    // A clip without speech can come back as the prompt itself ("Dictation with punctuation.").
    const text = stripPromptEcho(out.text, prompt)
    if (text === out.text) return out
    log.info('dropped the speech prompt read back by the model')
    return { ...out, text }
  }

  private async transcribeOnce(
    wav: Uint8Array,
    prompt: string | undefined,
    keyterms: string[],
    resolved: ResolvedStt,
    tier?: InferenceTier
  ): Promise<TranscribeOutput> {
    // The tier rides on this call only; resolved.cfg is shared with the release.
    const cfg = tier ? { ...resolved.cfg, tier } : resolved.cfg
    const provider = getSttProvider(cfg.kind)
    try {
      return await provider.transcribe({ wav, prompt, keyterms }, cfg)
    } catch (err) {
      const refreshed = await this.deps.inference.refreshedStt(resolved, err)
      if (refreshed) {
        resolved.cfg = refreshed
        return provider.transcribe(
          { wav, prompt, keyterms },
          tier ? { ...refreshed, tier } : refreshed
        )
      }
      const e = err instanceof SttError ? err : null
      const fallbackModel = resolved.fallbackModel
      if (e?.retryable && fallbackModel && fallbackModel !== cfg.model) {
        log.warn(
          `STT ${cfg.model} failed (${e.kind}: ${e.message}); retrying with ${fallbackModel}`
        )
        return provider.transcribe({ wav, prompt, keyterms }, { ...cfg, model: fallbackModel })
      }
      throw err
    }
  }

  private enqueueInject(
    text: string,
    pressEnter: boolean,
    s: Settings,
    replaceSelection: boolean,
    forceMethod?: 'clipboard'
  ): Promise<InjectResult> {
    const run = async (): Promise<InjectResult> => {
      // One wait for the hotkey to come up, before our own keystrokes. (It was waited for again
      // inside injectText, after beginSynthetic, where no release could be seen: a key the hook
      // thought held cost 1.5 s twice on every insertion.)
      // Say what the pill is waiting for instead of a vague "Transcribing…" while it waits.
      if (this.deps.hook.anyKeyDown && !this.active)
        this.deps.overlay.setState({ phase: 'processing', message: 'Release the keys to insert…' })
      const released = await this.deps.hook.waitForKeysUp(1500)
      if (!released)
        log.warn(
          `keys still held after 1.5 s (${(this.deps.hook as Partial<HookService>).heldKeys?.join(', ') ?? '?'}); inserting anyway`
        )
      this.deps.hook.beginSynthetic()
      try {
        // Replacing a selection through the clipboard is unreliable when we own the X CLIPBOARD
        // (GTK paste can fail to consume the selection), so type over it directly.
        const method =
          forceMethod ??
          (replaceSelection && process.platform !== 'win32' ? 'type' : s.injection.method)
        return await injectText(text, {
          method,
          restoreClipboard: s.injection.restoreClipboard,
          restoreClipboardDelayMs: s.injection.restoreClipboardDelayMs,
          typeChunkSize: s.injection.typeChunkSize,
          typeChunkDelayMs: s.injection.typeChunkDelayMs,
          pressEnter
        })
      } finally {
        // Keep suppressing briefly so the trailing synthesized key-ups are ignored too.
        this.deps.hook.endSynthetic(200)
      }
    }
    const result = this.injectQueue.then(run, run)
    this.injectQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  /** The focused window, and the text before its caret when it can be read (never fails). */
  private windowWithText(): Promise<ActiveWindowInfo> {
    const w = this.deps.getActiveWindow().catch(() => ({ title: '', app: '' }))
    const text = this.deps.getPrecedingText?.().catch(() => '') ?? Promise.resolve('')
    return Promise.all([w, text]).then(([info, precedingText]) =>
      precedingText ? { ...info, precedingText } : info
    )
  }

  /** What the model is told about this dictation besides the transcript. */
  formatContext(
    s: Settings,
    style: ResolvedStyle,
    app: AppContext,
    precedingText?: string
  ): FormatContext {
    return {
      category: app.category,
      ...(precedingText?.trim() ? { precedingText } : {}),
      app: app.app || undefined,
      tone: style.tone,
      language: s.stt.language,
      instructions: style.instructions,
      dictionary: s.dictionary,
      // Snippet triggers are expanded after the model; it must leave them alone.
      keepVerbatim: s.snippets.map((x) => x.trigger),
      // The profile: how much layout the model may add, and whether it polishes grammar. Sent
      // only when not the default, so the request is the same as before for everyone else.
      ...(style.layout !== 'auto' ? { layout: style.layout } : {}),
      ...(style.grammar !== 'polish' ? { grammar: style.grammar } : {})
    }
  }

  /**
   * A dictation that produced nothing still shows up in History with what went wrong and, when the
   * audio was stored, can be sent again from there. A retry that fails again replaces the entry.
   */
  private recordFailure(
    job: ProcessJob,
    raw: string,
    app: AppContext,
    timings: StageTimings,
    resolved: ResolvedStt | null,
    error: string
  ): void {
    const s = this.deps.settings.get()
    const entry: HistoryEntry = {
      id: job.id,
      createdAt: job.previous?.createdAt ?? Date.now(),
      mode: job.mode,
      rawText: raw || job.previous?.rawText || '',
      finalText: '',
      wordCount: 0,
      speechMs: timings.recordMs,
      appName: app.app || job.previous?.appName || undefined,
      provider: resolved?.provider ?? s.stt.kind,
      model: resolved?.cfg.model ?? s.stt.model,
      injected: false,
      llmUsed: false,
      timings,
      error,
      recording: job.recording,
      attempts: job.attempts > 1 ? job.attempts : undefined
    }
    if (job.previous) this.deps.history.replace(entry)
    else this.deps.history.add(entry)
  }

  private updateStats(entry: HistoryEntry): void {
    const s = this.deps.settings.get()
    const today = localDay(new Date(entry.createdAt))
    const yesterday = localDay(new Date(entry.createdAt - 86400000))
    let streak = s.stats.streakDays
    if (s.stats.lastSessionDay !== today)
      streak = s.stats.lastSessionDay === yesterday ? streak + 1 : 1
    this.deps.settings.patch({
      stats: {
        totalWords: s.stats.totalWords + entry.wordCount,
        totalSessions: s.stats.totalSessions + 1,
        totalSpeechMs: s.stats.totalSpeechMs + entry.speechMs,
        streakDays: streak,
        lastSessionDay: today
      }
    })
  }

  private showNotice(message: string): void {
    this.deps.overlay.setState({ phase: 'error', message })
  }

  /**
   * `retryId`: the failed dictation's audio is stored, so the pill offers to send it again.
   * `limit`: the plan limit that refused it, so the pill can explain and offer the ways forward.
   * `service`: the Murmur service that is unavailable, so the pill can say so calmly.
   */
  private showError(
    message: string,
    retryId?: string,
    limit?: LimitNotice,
    service?: ServiceNotice
  ): void {
    if (this.deps.settings.get().general.sounds) this.deps.overlay.playSound('error')
    this.deps.overlay.setState({ phase: 'error', message, retryId, limit, service })
  }
}

/** `fast`, or `normal (asked fast, not_configured)` when the instance could not honour the request. */
export function speedLogNote(speed: SpeedOutcome): string {
  return speed.used === speed.requested
    ? speed.used
    : `${speed.used} (asked ${speed.requested}, ${speed.fallback ?? 'fallback'})`
}

/** The plan limit behind an error, when a Murmur instance refused (or paused) on one. */
export function planLimitOf(err: unknown): LimitNotice | undefined {
  if (!(err instanceof SttError) || !err.limit) return undefined
  return isPlanLimit(err.limit.limit) ? err.limit : undefined
}

/** The service notice behind an error, when a Murmur instance said its provider is down. */
export function serviceNoticeOf(err: unknown): ServiceNotice | undefined {
  return err instanceof SttError ? err.service : undefined
}

/**
 * At release, the pieces and tail speculation sent while recording get this long before the whole
 * dictation is transcribed instead (Oct 15 2026: a stalled piece held a release for minutes).
 */
export const STREAM_WAIT_MS = 8_000
/** A release tail of at most this many words is formatted by rules (SHORT_TAIL_WORDS in the gateway). */
export const SHORT_TAIL_WORDS = 6

/**
 * What the one-call release needs, known at release without waiting: the speculation's formatted
 * last sentence (the prefix the tail continues), the text before it, and the base request. Null
 * when the speculation is missing or not formatted yet.
 */
async function releasePlan(
  streamed: StreamedPrefix
): Promise<{ prefix: string; before: string; format: Record<string, unknown> } | null> {
  if (!streamed.spec) return null
  const spec = await settledNow(streamed.spec.result)
  if (spec === PENDING || spec === null) return null
  const f = await settledNow(spec.format)
  if (f === PENDING || f === null || f === 'empty') return null
  const at = lastSentenceStart(f.text)
  const head = f.text.slice(0, at).trim()
  if (!head) return null
  return { prefix: f.text.slice(at), before: head, format: {} }
}
const PENDING = Symbol('pending')

/**
 * The value of `p` if it has already settled (null if it failed), PENDING if not; never waits.
 * Racing `p.catch()` against `Promise.resolve(PENDING)` always answered PENDING: the `.catch()`
 * promise settles a tick after `p`, so the one-call release never ran (Oct 15 to Nov 2 2026).
 */
async function settledNow<T>(p: Promise<T>): Promise<T | null | typeof PENDING> {
  return Promise.race([
    p.catch(() => null),
    new Promise<typeof PENDING>((r) => setImmediate(() => r(PENDING)))
  ])
}

/** The longest the paragraph and list layout of a long dictation may add to its release. */
export const LAYOUT_TIMEOUT_MS = 4_000
/** How long release waits for a piece still out before sending it again (racing the original). */
export const PIECE_RESEND_AFTER_MS = 3_000
/** How long release waits for a piece's formatting still out before formatting it again. */
export const FORMAT_RESEND_AFTER_MS = 1_500
/** Pieces sent again (speech or formatting) at once at release; the gateway allows 3 formats. */
export const MAX_RESENDS_IN_FLIGHT = 2

/** The first of `ps` to resolve; rejects only when all of them reject. */
export function firstOf<T>(ps: Promise<T>[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let failed = 0
    for (const p of ps)
      p.then(resolve, (err: unknown) => {
        if (++failed === ps.length) reject(err)
      })
  })
}

export const RELEASE_TIMEOUT_MESSAGE = 'Murmur took too long to transcribe this — tap Retry'

/**
 * The longest a release may take: 30 s plus 0.1 s per second of audio, at most 4 minutes (a
 * 30-minute dictation whose pieces all failed is transcribed again in pieces, which takes a while).
 */
export function releaseDeadlineMs(audioSec: number): number {
  return Math.min(240_000, Math.round(30_000 + audioSec * 100))
}

export class ReleaseTimeoutError extends Error {
  constructor(ms: number) {
    super(`timed out after ${ms} ms`)
    this.name = 'ReleaseTimeoutError'
  }
}

/** `p`, or a ReleaseTimeoutError once `ms` have passed. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReleaseTimeoutError(ms)), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

export function friendlyError(err: unknown): string {
  if (err instanceof SttError) {
    // The Murmur gateway (and the router in front of it) already speak to the user.
    if (err.code && MURMUR_ERROR_CODES.has(err.code)) return err.message
    switch (err.kind) {
      case 'auth':
        return 'Authentication failed — check your API key'
      case 'model':
        return err.suggestedModels.length
          ? `Model not available. Try: ${err.suggestedModels.slice(0, 3).join(', ')}`
          : `Model not available: ${err.message}`
      case 'rate-limit':
        return 'Rate limited by the provider — try again in a moment'
      case 'network':
        return err.message
      case 'timeout':
        return 'The server took too long to respond'
      case 'server':
        return `Provider error: ${err.message}`
      default:
        return err.message
    }
  }
  if (err instanceof Error) return err.message
  return String(err)
}
