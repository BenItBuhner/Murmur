package app.murmur.android.dictation

import app.murmur.android.stt.adaptiveThreshold
import app.murmur.android.stt.rmsDb
import app.murmur.android.stt.SttException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

/**
 * Where to cut a long dictation while it is still being spoken, matching the desktop
 * (apps/desktop/src/core/audio/chunker.ts). Oct 2026: 300 ms pauses cut mid-sentence, so only
 * pauses of 700 ms and more are taken, and pieces may run to 30 s.
 */
data class ChunkPlan(
    val minSec: Double = 18.0,
    val maxSec: Double = 30.0,
    val pauseMs: Int = 700,
    val fallbackPauseMs: Int = 240
)

private const val FRAME_MS = 20

/**
 * Pieces sent at once (desktop: MAX_PIECES_IN_FLIGHT). A long session on a slow network queues the
 * rest instead of opening one request per piece (a 30-minute dictation is ~200 pieces).
 */
const val MAX_PIECES_IN_FLIGHT = 4
/** A piece that fails is sent once more before the dictation falls back to slower paths. */
const val PIECE_RETRIES = 1
/**
 * Pieces sent again per dictation, retries while speaking and resends at release together
 * (desktop: MAX_PIECE_RESENDS). Every resend spends the speech provider's daily allowance.
 */
const val MAX_PIECE_RESENDS = 3
/** A retry waits a random 300-800 ms, so pieces that failed together do not come back together. */
const val PIECE_RETRY_MIN_MS = 300L
const val PIECE_RETRY_MAX_MS = 800L
/** A Retry-After longer than this is not waited out while speaking; the release resend decides. */
const val MAX_RETRY_AFTER_MS = 5_000L
/** A piece with less voiced audio than this has no words in it and is not sent (desktop: analyze minSpeechMs). */
const val MIN_PIECE_SPEECH_MS = 200

/** What is left of a dictation's piece resends. */
class ResendBudget(start: Int = MAX_PIECE_RESENDS) {
    private val left = java.util.concurrent.atomic.AtomicInteger(start)
    fun take(): Boolean = left.getAndUpdate { if (it > 0) it - 1 else it } > 0
    val remaining: Int get() = left.get()
}

/**
 * How long to wait before sending a failed piece again, or null when it must not be: a 4xx (a 429
 * included) is the server saying no. A Retry-After is honoured; over MAX_RETRY_AFTER_MS means not now.
 */
fun pieceRetryDelay(err: Throwable, random: () -> Double = { Math.random() }): Long? {
    val e = err as? SttException
    val status = e?.status
    if (status != null && status in 400..499) return null
    val jitter = PIECE_RETRY_MIN_MS + (random() * (PIECE_RETRY_MAX_MS - PIECE_RETRY_MIN_MS)).toLong()
    val after = e?.retryAfterMs ?: return jitter
    return if (after > MAX_RETRY_AFTER_MS) null else maxOf(jitter, after)
}

/** Voiced time in a piece: 20 ms frames at or over the threshold. */
fun voicedMs(pcm: ShortArray, sampleRate: Int, thresholdDb: Double): Int {
    val frameLen = maxOf(1, sampleRate * 20 / 1000)
    var n = 0
    for (f in 0 until pcm.size / frameLen) if (rmsDb(pcm, f * frameLen, (f + 1) * frameLen) >= thresholdDb) n++
    return n * 20
}
/** Clips longer than this are transcribed in pieces, never as one request (the gateway caps a clip at 600 s). */
const val LONG_CLIP_SEC = 240.0

/** Audio repeated at the start of the next piece after a cut that may split a word. */
const val FORCED_OVERLAP_SEC = 1.0
/** After a clean cut, the next piece starts this far back (still inside the pause). */
const val PAUSE_LEAD_IN_SEC = 0.3

/**
 * A cut: sample index, the pause it sits in (ms), whether it may split a word, and whether the
 * pause is still going on at the end of the audio (the speaker may be done).
 */
data class ChunkCut(val at: Int, val pauseMs: Int, val forced: Boolean, val trailing: Boolean = false)

fun findChunkCutDetail(pcm: ShortArray, sampleRate: Int, thresholdDb: Double, plan: ChunkPlan = ChunkPlan()): ChunkCut? {
    val frame = sampleRate * FRAME_MS / 1000
    val from = (plan.minSec * sampleRate).toInt()
    if (pcm.size < from + frame) return null
    val need = (plan.pauseMs + FRAME_MS - 1) / FRAME_MS
    val maxAt = (plan.maxSec * sampleRate).toInt()
    val limit = minOf(pcm.size, maxAt)
    var run = 0
    var best = 0
    var bestEnd = -1
    var quietest = -1
    var quietestDb = Double.MAX_VALUE
    var at = from
    while (at + frame <= limit) {
        val db = rmsDb(pcm, at, at + frame)
        if (db < quietestDb) { quietestDb = db; quietest = at }
        if (db < thresholdDb) {
            run++
            if (run > best) { best = run; bestEnd = at + frame }
            if (run >= need) return ChunkCut(at + frame - run * frame / 2, run * FRAME_MS, false)
        } else run = 0
        at += frame
    }
    if (pcm.size < maxAt) return null
    if (best * FRAME_MS >= plan.fallbackPauseMs) return ChunkCut(bestEnd - best * frame / 2, best * FRAME_MS, false)
    return if (quietest >= 0) ChunkCut(quietest + frame / 2, 0, true) else null
}

/**
 * How often the stretch after the last piece is checked for a pause to speculate up to: often
 * enough that a trailing pause is caught within ~0.1 s of reaching [SPEC_TRAILING_PAUSE_MS].
 */
const val SPEC_CHECK_SEC = 0.1
/** A new speculation needs at least this much more audio than the last one covered. */
const val SPEC_MIN_GAIN_SEC = 2.0
/** Pauses at least this long are speculation points (the join repairs mid-sentence ones). */
const val SPEC_PAUSE_MS = 600
/**
 * A pause still going on at the end of the audio is a speculation point once it is this long: the
 * speaker may be about to stop, and a stop in that pause then finds everything said already
 * transcribed (Oct 27 2026: dictations under ~18 s did nothing while spoken, so
 * every stop waited for the whole speech + formatting round trip).
 */
const val SPEC_TRAILING_PAUSE_MS = 600
/** How far into a trailing pause its cut sits, at most (the rest of the pause goes up with the tail). */
private const val SPEC_TRAILING_CUT_MS = 300

/**
 * The last pause of at least [minPauseMs] in `pcm` that has ended, at least [minSec] in; mirrors
 * findSpecCut in apps/desktop/src/core/audio/chunker.ts. With [trailingPauseMs], a pause of at
 * least that long still going on at the end counts too (cut [SPEC_TRAILING_CUT_MS] into it at most).
 */
fun findSpecCut(
    pcm: ShortArray,
    sampleRate: Int,
    thresholdDb: Double,
    minPauseMs: Int = SPEC_PAUSE_MS,
    minSec: Double = 2.0,
    trailingPauseMs: Int? = null
): ChunkCut? {
    val frame = sampleRate * FRAME_MS / 1000
    val need = (minPauseMs + FRAME_MS - 1) / FRAME_MS
    val from = (minSec * sampleRate).toInt()
    var run = 0
    var best: ChunkCut? = null
    var at = 0
    while (at + frame <= pcm.size) {
        if (rmsDb(pcm, at, at + frame) < thresholdDb) run++
        else {
            if (run >= need && at >= from) best = ChunkCut(at - run * frame / 2, run * FRAME_MS, false)
            run = 0
        }
        at += frame
    }
    if (trailingPauseMs != null && run * FRAME_MS >= trailingPauseMs) {
        val start = at - run * frame
        if (start >= from) {
            val into = minOf(run * frame / 2, SPEC_TRAILING_CUT_MS * sampleRate / 1000)
            return ChunkCut(start + into, run * FRAME_MS, false, trailing = true)
        }
    }
    return best
}

/** Sample index to cut `pcm` at, or null to keep listening. */
fun findChunkCut(pcm: ShortArray, sampleRate: Int, thresholdDb: Double, plan: ChunkPlan = ChunkPlan()): Int? =
    findChunkCutDetail(pcm, sampleRate, thresholdDb, plan)?.at

/**
 * Sends a long dictation to speech recognition in pieces while it is spoken. [poll] is called
 * from the listening loop; at release [finish] says how many samples the pieces cover.
 */
class ChunkStreamer(
    private val scope: CoroutineScope,
    private val read: (from: Int) -> ShortArray,
    private val sampleRate: Int,
    private val floorDb: Double,
    private val plan: ChunkPlan = ChunkPlan(),
    /** Told about each piece as it is sent, in order (for formatting it once its text is in). */
    private val onPiece: (index: Int, text: Deferred<String>) -> Unit = { _, _ -> },
    /**
     * Speculates on the stretch after the last piece, up to a pause, while the user keeps talking
     * (null: never). Told about it like [onPiece], with the number of pieces before it.
     */
    private val onSpec: ((pieces: Int, text: Deferred<String>) -> Unit)? = null,
    maxPiecesInFlight: Int = MAX_PIECES_IN_FLIGHT,
    /** Shared with the release's resends, so both stay inside MAX_PIECE_RESENDS. */
    val resends: ResendBudget = ResendBudget(),
    private val transcribe: suspend (pcm: ShortArray, index: Int) -> String
) {
    private val gate = Semaphore(maxPiecesInFlight)

    /**
     * One piece: queued behind the others in flight, and sent once more if it fails, after a short
     * random wait, unless the server refused it (4xx, 429) or the dictation's resends are used up.
     */
    private suspend fun send(piece: ShortArray, index: Int): String {
        var left = PIECE_RETRIES
        while (true) {
            try {
                return gate.withPermit { transcribe(piece, index) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val wait = if (left-- > 0) pieceRetryDelay(e) else null
                if (wait == null || !resends.take()) throw e
                kotlinx.coroutines.delay(wait)
            }
        }
    }

    private var committed = 0
    /** Samples before [committed] the next piece (or the tail) repeats. */
    private var overlap = 0
    private val pieces = ArrayList<Deferred<String>>()
    /** Where each piece sits in the recording: first sample to end, overlap included. */
    private val ranges = ArrayList<Pair<Int, Int>>()
    private var nextCheck = (plan.minSec * sampleRate).toInt()
    @Volatile private var closed = false
    private var specAt = -1
    private var specRestFrom = 0
    private var specText: Deferred<String>? = null
    private var nextSpecCheck = 0

    @Synchronized
    fun poll(totalSamples: Int) {
        if (closed) return
        maybeSpeculate(totalSamples)
        if (totalSamples - committed < nextCheck) return
        val pending = read(committed)
        val found = findChunkCutDetail(pending, sampleRate, adaptiveThreshold(pending, sampleRate, floorDb), plan)
        if (found == null) {
            nextCheck = pending.size + sampleRate / 4
            return
        }
        val cut = found.at
        val piece = if (overlap > 0) read(committed - overlap).copyOfRange(0, overlap + cut) else pending.copyOfRange(0, cut)
        val index = pieces.size
        val text = scope.async { send(piece, index) }
        pieces.add(text)
        ranges.add((committed - (if (overlap > 0) overlap else 0)) to (committed + cut))
        onPiece(index, text)
        committed += cut
        specText = null // the piece covers it
        specAt = -1
        nextSpecCheck = 0
        val leadIn = if (found.forced) FORCED_OVERLAP_SEC else minOf(PAUSE_LEAD_IN_SEC, maxOf(0.0, found.pauseMs / 2000.0 - 0.05))
        overlap = minOf(cut, (leadIn * sampleRate).toInt())
        nextCheck = (plan.minSec * sampleRate).toInt()
    }

    private fun maybeSpeculate(total: Int) {
        val notify = onSpec ?: return
        // Short dictations (no piece yet) speculate only at a pause still going on, where the speaker
        // may be done: a speculation at a pause they spoke on after saves little there (the tail
        // still goes up at release) and each one re-sends the whole stretch (Oct 27 2026: one at
        // every pause overloaded the background speech pool, which is also the release's hedge).
        if (total - committed < nextSpecCheck) return
        nextSpecCheck = total - committed + (SPEC_CHECK_SEC * sampleRate).toInt()
        val pending = read(committed)
        val cut = findSpecCut(pending, sampleRate, adaptiveThreshold(pending, sampleRate, floorDb), trailingPauseMs = SPEC_TRAILING_PAUSE_MS) ?: return
        if (committed == 0 && !cut.trailing) return
        if (specAt >= 0 && cut.at < specAt + SPEC_MIN_GAIN_SEC * sampleRate) return
        // One speculation at a time: a newer one waits for the last to come back, so a slow pool is
        // not handed more of the same audio while it is behind.
        if (specText?.isActive == true) return
        val pcm = if (overlap > 0) read(committed - overlap).copyOfRange(0, overlap + cut.at) else pending.copyOfRange(0, cut.at)
        val index = pieces.size
        val text = scope.async { transcribe(pcm, index) }
        val lead = (minOf(PAUSE_LEAD_IN_SEC, maxOf(0.0, cut.pauseMs / 2000.0 - 0.05)) * sampleRate).toInt()
        specAt = cut.at
        specRestFrom = cut.at - lead
        specText = text
        notify(index, text)
    }

    val piecesSent: Int @Synchronized get() = pieces.size

    /** Whether there is anything to hand over at release: a piece or a tail speculation. */
    val hasWork: Boolean @Synchronized get() = pieces.isNotEmpty() || specText != null

    @Synchronized
    fun finish(): Streamed {
        closed = true
        val all = ArrayList(pieces)
        val spec = specText
        return Streamed(committed - overlap, spec?.let { committed + specRestFrom }, spec, all, ArrayList(ranges), resends) { all.awaitAll() }
    }
}

/** What was transcribed while the user spoke: samples covered, and the pieces' texts. */
class Streamed(
    val samples: Int,
    /** Where the audio after the tail speculation starts, when there is one. */
    val specSamples: Int? = null,
    val specText: Deferred<String>? = null,
    /** Each piece's own text, and where its audio sits in the recording, to resend it alone. */
    val pieces: List<Deferred<String>> = emptyList(),
    val ranges: List<Pair<Int, Int>> = emptyList(),
    /** The dictation's piece resends left (streamed retries already took theirs). */
    val resends: ResendBudget? = null,
    val texts: suspend () -> List<String>
)

/**
 * Transcribes a recording that is already complete in pieces cut at pauses, the same way pieces
 * are cut while recording, at most [MAX_PIECES_IN_FLIGHT] at a time (desktop: transcribeInPieces).
 * For a long dictation whose streamed pieces failed, and for Retry of one: a 30-minute clip never
 * goes up as one request. The last text is the rest after the final cut.
 */
suspend fun transcribeInPieces(
    pcm: ShortArray,
    sampleRate: Int,
    floorDb: Double,
    plan: ChunkPlan = ChunkPlan(),
    transcribe: suspend (pcm: ShortArray, index: Int) -> String
): List<String> = coroutineScope {
    var total = 0
    val streamer = ChunkStreamer(this, { from -> pcm.copyOfRange(minOf(from, total), total) }, sampleRate, floorDb, plan, transcribe = transcribe)
    val step = sampleRate / 4
    total = minOf(step, pcm.size)
    while (true) {
        streamer.poll(total)
        if (total >= pcm.size) break
        total = minOf(total + step, pcm.size)
    }
    val done = streamer.finish()
    val rest = pcm.copyOfRange(minOf(done.samples, pcm.size), pcm.size)
    val pieces = done.texts()
    val last = if (rest.size >= sampleRate / 4) transcribe(rest, pieces.size) else ""
    pieces + last
}

/** Above this many words, a whole transcript is formatted in groups (desktop: LONG_FORMAT_WORDS). */
const val LONG_FORMAT_WORDS = 600
/** Words per group when a long transcript is formatted in groups, cut at sentence ends. */
const val FORMAT_GROUP_WORDS = 250

/** Splits a transcript at sentence ends into groups of about [size] words (desktop: formatGroups). */
fun formatGroups(text: String, size: Int = FORMAT_GROUP_WORDS): List<String> {
    val sentences = text.trim().split(Regex("(?<=[.!?])\\s+"))
    val groups = ArrayList<String>()
    val cur = ArrayList<String>()
    var words = 0
    for (sentence in sentences) {
        val n = sentence.split(Regex("\\s+")).count { it.isNotEmpty() }
        if (words > 0 && words + n > size) {
            groups.add(cur.joinToString(" "))
            cur.clear()
            words = 0
        }
        cur.add(sentence)
        words += n
    }
    if (cur.isNotEmpty()) groups.add(cur.joinToString(" "))
    return groups
}
