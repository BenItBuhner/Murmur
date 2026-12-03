package app.murmur.android

import app.murmur.android.dictation.ChunkStreamer
import app.murmur.android.dictation.MAX_PIECE_RESENDS
import app.murmur.android.dictation.MIN_PIECE_SPEECH_MS
import app.murmur.android.dictation.ResendBudget
import app.murmur.android.dictation.pieceRetryDelay
import app.murmur.android.dictation.voicedMs
import app.murmur.android.stt.SttErrorKind
import app.murmur.android.stt.SttException
import app.murmur.android.stt.adaptiveThreshold
import app.murmur.android.stt.errorFromResponse
import app.murmur.android.stt.parseRetryAfter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.sin

/** Bounded piece retries and the speech-frame gate (desktop: tests/dictation-streaming.test.ts). */
class PieceBudgetTest {
    private val rate = 16_000
    private fun loud(sec: Double) = ShortArray((sec * rate).toInt()) { (sin(it / 9.0) * 9000).toInt().toShort() }

    @Test
    fun `no retry on 4xx or 429, jittered 300-800 ms otherwise, Retry-After honoured`() {
        assertNull(pieceRetryDelay(SttException("rate limited", SttErrorKind.RATE_LIMIT, 429)))
        assertNull(pieceRetryDelay(SttException("bad", SttErrorKind.BAD_REQUEST, 400)))
        val d = pieceRetryDelay(SttException("down", SttErrorKind.SERVER, 503)) { 0.5 }!!
        assertEquals(550L, d)
        assertTrue(pieceRetryDelay(java.io.IOException("reset")) { 0.0 }!! in 300L..800L)
        assertEquals(2_000L, pieceRetryDelay(errorFromResponse(503, "{}", "2")) { 0.0 })
        assertNull(pieceRetryDelay(errorFromResponse(503, "{}", "30")))
        assertEquals(1_500L, parseRetryAfter("1.5"))
        assertNull(parseRetryAfter(""))
    }

    @Test
    fun `resends are capped per dictation`() {
        val b = ResendBudget()
        repeat(MAX_PIECE_RESENDS) { assertTrue(b.take()) }
        assertTrue(!b.take())
        assertEquals(0, b.remaining)
    }

    @Test
    fun `every piece failing with 503 sends at most pieces + MAX_PIECE_RESENDS requests`() = runBlocking {
        val clip = loud(120.0)
        for (s in generateSequence(3.4) { it + 4 }.takeWhile { it < 119 }) clip.fill(0, (s * rate).toInt(), minOf(clip.size, ((s + 0.8) * rate).toInt()))
        var fed = 0
        val calls = AtomicInteger()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val streamer = ChunkStreamer(scope, { from -> clip.copyOfRange(from, fed) }, rate, -48.0) { _, _ ->
            calls.incrementAndGet()
            throw SttException("upstream 503", SttErrorKind.SERVER, 503)
        }
        while (fed < clip.size) {
            fed = minOf(clip.size, fed + 1600)
            streamer.poll(fed)
        }
        val streamed = streamer.finish()
        streamed.pieces.forEach { runCatching { it.await() } }
        val pieces = streamed.pieces.size
        assertTrue(pieces >= 4)
        assertEquals(pieces + MAX_PIECE_RESENDS, calls.get())
    }

    @Test
    fun `a 429 piece is not sent again while speaking`() = runBlocking {
        val clip = loud(50.0)
        for (s in generateSequence(3.4) { it + 4 }.takeWhile { it < 50 }) clip.fill(0, (s * rate).toInt(), ((s + 0.8) * rate).toInt())
        var fed = 0
        val calls = AtomicInteger()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val streamer = ChunkStreamer(scope, { from -> clip.copyOfRange(from, fed) }, rate, -48.0) { _, _ ->
            calls.incrementAndGet()
            throw SttException("rate limited", SttErrorKind.RATE_LIMIT, 429)
        }
        while (fed < clip.size) {
            fed = minOf(clip.size, fed + 1600)
            streamer.poll(fed)
        }
        val streamed = streamer.finish()
        streamed.pieces.forEach { runCatching { it.await() } }
        assertEquals(streamed.pieces.size, calls.get())
        assertEquals(MAX_PIECE_RESENDS, streamed.resends!!.remaining)
    }

    @Test
    fun `speech-frame gate skips silence and clicks but keeps quiet speech`() {
        val silence = ShortArray(20 * rate) { ((it * 7919) % 7 - 3).toShort() }
        assertTrue(voicedMs(silence, rate, minOf(adaptiveThreshold(silence, rate, -66.0), -48.0)) < MIN_PIECE_SPEECH_MS)
        val click = silence.copyOf().also { for (i in 0 until rate / 20) it[5 * rate + i] = 12000 }
        assertTrue(voicedMs(click, rate, minOf(adaptiveThreshold(click, rate, -66.0), -48.0)) < MIN_PIECE_SPEECH_MS)
        // 300 ms of quiet speech (~-50 dB) in 20 s of near-silence is kept.
        val quiet = silence.copyOf().also { for (i in 0 until (0.3 * rate).toInt()) it[8 * rate + i] = (sin(i / 9.0) * 150).toInt().toShort() }
        assertTrue(voicedMs(quiet, rate, minOf(adaptiveThreshold(quiet, rate, -66.0), -48.0)) >= MIN_PIECE_SPEECH_MS)
        // Syllable-shaped speech at -32 dB is kept.
        val soft = ShortArray(20 * rate) { (abs(sin(Math.PI * 4 * it / rate)) * sin(it / 9.0) * 1000).toInt().toShort() }
        assertTrue(voicedMs(soft, rate, minOf(adaptiveThreshold(soft, rate, -66.0), -48.0)) >= MIN_PIECE_SPEECH_MS)
    }
}
