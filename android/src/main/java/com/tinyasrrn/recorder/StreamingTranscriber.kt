package com.tinyasrrn.recorder

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ActivityCompat
import com.tinyasrrn.LogText
import com.tinyasrrn.vad.SileroVad
import com.tinyasrrn.engine.CpuCores
import com.tinyasrrn.engine.FileWord
import com.tinyasrrn.engine.TinyAsrEngine
import java.io.BufferedInputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Continuous transcription: mic -> Silero VAD -> utterance segments -> TinyASR.
 *
 * TinyASR is run on whole utterances (cut at pauses), not fixed 1s chunks, so it keeps
 * sentence context. While someone is speaking, the in-progress utterance is transcribed
 * as a partial result whenever the worker is idle; the final result replaces it.
 */
class StreamingTranscriber(
    private val context: Context,
    private val engine: TinyAsrEngine,
    // Must be single-threaded; shared with engine initialization so jobs queue behind it
    private val worker: ExecutorService,
    private val listener: Listener,
    private val config: Config = Config(),
) {
    data class Config(
        // Silero's default is 0.5; quiet words after a pause (far-field, fan noise) scored just under it
        val speechThreshold: Float = 0.45f,
        val silenceThreshold: Float = 0.3f,   // hysteresis: below this counts as silence
        val endSilenceMs: Int = 700,          // pause that ends an utterance
        val minUtteranceMs: Int = 1000,       // shorter utterances wait to merge with the next one...
        val maxHoldSilenceMs: Int = 2000,     // ...unless the pause is this long
        val minSpeechMs: Int = 250,           // below this it's not transcribed on its own...
        val carryWindowMs: Int = 2000,        // ...but joins the next utterance if that starts this soon
        val maxUtteranceMs: Int = 20_000,     // force a cut, so text keeps coming
        val preRollMs: Int = 800,             // audio kept from before speech onset (catches soft starts)
        val livePartials: Boolean = true,
        val partialIntervalMs: Int = 600,
        // Start transcribing this soon after speech stops; reused as the final if no more speech comes
        val speculativeSilenceMs: Int = 200,
        val prompt: String? = null,           // names and terms to prefer
        val language: String? = null,         // code or "auto"; null = the model's main one
        val languages: List<String>? = null,  // with "auto": the languages to choose from (null = the model's)
        // Testing: stream this 16 kHz mono 16-bit WAV in real time instead of the microphone.
        // Relative paths are under the app's external files dir (adb can push there)
        val audioFile: String? = null,
    )

    interface Listener {
        // `language`: code the text was transcribed as
        /** [words]: with times from the start of the recording's audio. */
        fun onTranscript(
            segmentId: Int, text: String, words: List<FileWord>, isFinal: Boolean, audioMs: Int, latencyMs: Long, language: String,
        )
        fun onError(message: String)
        // "interrupted": the system silenced our microphone (a call, or another app with capture
        // priority); "resumed" when audio comes back
        fun onStateChange(state: String)
    }

    private val running = AtomicBoolean(false)
    private val workerBusy = AtomicBoolean(false)
    // Live partials only update the UI: after one that took T ms, wait at least T before the next,
    // so they use at most half the CPU and finals start promptly on slow phones too. On fast ones
    // partialIntervalMs is the limit
    @Volatile private var nextLivePartialAt = 0L
    private var audioThread: Thread? = null

    fun start() {
        if (!running.compareAndSet(false, true)) return
        audioThread = Thread({ audioLoop() }, "TinyAsrAudio").also { it.start() }
    }

    /** Stops capture, transcribes the trailing utterance and waits for all pending results. */
    fun stop() {
        if (!running.compareAndSet(true, false)) return
        audioThread?.join()
        audioThread = null
        // Drain: the worker is single-threaded, so this runs after every queued job
        worker.submit {}.get(60, TimeUnit.SECONDS)
    }

    /**
     * Text without a letter or digit (a lone "." for noise) is treated like an empty result.
     */
    private fun dropNonSpeech(text: String): String = if (text.none(Char::isLetterOrDigit)) "" else text

    /**
     * Android 10+: when a call or a higher-priority app takes the microphone, AudioRecord keeps
     * delivering silence rather than failing. The recording callback says when that starts and ends.
     */
    private fun watchSilencing(record: AudioRecord): AudioManager.AudioRecordingCallback? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
        val callback = object : AudioManager.AudioRecordingCallback() {
            private var silenced = false
            override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                val mine = configs.firstOrNull { it.clientAudioSessionId == record.audioSessionId } ?: return
                if (mine.isClientSilenced == silenced) return
                silenced = mine.isClientSilenced
                Log.i(TAG, "Microphone ${if (silenced) "silenced" else "restored"} by the system")
                listener.onStateChange(if (silenced) "interrupted" else "resumed")
            }
        }
        record.registerAudioRecordingCallback(context.mainExecutor, callback)
        return callback
    }

    @SuppressLint("MissingPermission")
    private fun audioLoop() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        config.audioFile?.let { return fileLoop(it) }
        if (ActivityCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            listener.onError("RECORD_AUDIO permission not granted")
            running.set(false)
            return
        }

        val chunk = SileroVad.CHUNK_SIZE
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
        )
        val record = AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuf, chunk * 2 * 8)
        )
        val vad = SileroVad(context)
        val silenceCallback = watchSilencing(record)
        try {
            record.startRecording()
            val pcm = ShortArray(chunk)
            val frame = FloatArray(chunk)
            val seg = Segmenter()
            // Audio received vs wall time: if the process is frozen or the CPU sleeps (some OEMs do
            // this to foreground services with the screen off), AudioRecord's small buffer
            // overflows and that audio is gone. Logged so such losses are visible.
            val startedAt = SystemClock.elapsedRealtime()
            var receivedSamples = 0L
            var lastFrameAt = startedAt
            var lastHeartbeat = startedAt

            while (running.get()) {
                var read = 0
                while (read < chunk && running.get()) {
                    val n = record.read(pcm, read, chunk - read)
                    if (n < 0) throw IllegalStateException("AudioRecord.read error $n")
                    read += n
                }
                if (read < chunk) break
                val now = SystemClock.elapsedRealtime()
                receivedSamples += chunk
                if (now - lastFrameAt > AUDIO_GAP_MS) Log.w(TAG, "Audio gap: no microphone audio for ${now - lastFrameAt}ms")
                lastFrameAt = now
                if (now - lastHeartbeat >= HEARTBEAT_MS) {
                    lastHeartbeat = now
                    val wallMs = now - startedAt
                    val audioMs = receivedSamples * 1000 / SAMPLE_RATE
                    Log.i(TAG, "Audio heartbeat: wall=${wallMs}ms audio=${audioMs}ms lost=${(wallMs - audioMs).coerceAtLeast(0)}ms")
                }
                for (i in 0 until chunk) frame[i] = pcm[i] / 32768f
                seg.push(frame, vad.process(frame))
                if (seg.consumeVadReset()) vad.reset()
            }
            seg.flush(force = true)
        } catch (e: Exception) {
            Log.e(TAG, "Audio loop failed", e)
            listener.onError(e.message ?: e.toString())
        } finally {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && silenceCallback != null) {
                record.unregisterAudioRecordingCallback(silenceCallback)
            }
            runCatching { record.stop() }
            record.release()
            vad.close()
        }
    }

    /** Testing: feeds a WAV file in 100 ms steps paced by the wall clock, as a microphone would. */
    private fun fileLoop(path: String) {
        val vad = SileroVad(context)
        try {
            val file = path.removePrefix("file://").let {
                if (it.startsWith("/")) File(it) else File(context.getExternalFilesDir(null), it)
            }
            val chunk = SileroVad.CHUNK_SIZE
            val frame = FloatArray(chunk)
            val seg = Segmenter()
            // Streamed, not loaded: an hour of 16 kHz audio is 230 MB as floats, past the heap limit
            WavStream(file).use { wav ->
                val t0 = SystemClock.elapsedRealtime()
                var fed = 0L
                while (running.get()) {
                    val available = (SystemClock.elapsedRealtime() - t0) * SAMPLE_RATE / 1000
                    if (fed + chunk > available) {
                        Thread.sleep(100)
                        continue
                    }
                    if (!wav.read(frame)) break
                    fed += chunk
                    seg.push(frame, vad.process(frame))
                    if (seg.consumeVadReset()) vad.reset()
                }
            }
            // Like a microphone that keeps running: wait for stop()
            while (running.get()) Thread.sleep(50)
            seg.flush(force = true)
        } catch (e: Exception) {
            Log.e(TAG, "File loop failed", e)
            listener.onError(e.message ?: e.toString())
        } finally {
            vad.close()
        }
    }

    /** Reads a 16 kHz mono 16-bit WAV's samples a frame at a time, so file length costs no memory. */
    private class WavStream(file: File) : Closeable {
        private val input = DataInputStream(BufferedInputStream(FileInputStream(file), 64 * 1024))
        private var remaining = 0L // bytes of sample data left (a truncated file ends at EOF instead)
        private var bytes = ByteArray(0)

        init {
            try {
                val riff = ByteArray(12).also { input.readFully(it) }
                require(ascii(riff, 0) == "RIFF" && ascii(riff, 8) == "WAVE") { "Not a WAV file: $file" }
                var channels = 0
                var rate = 0
                var bits = 0
                val header = ByteArray(8)
                while (true) {
                    try {
                        input.readFully(header)
                    } catch (e: EOFException) {
                        throw IllegalArgumentException("No audio data in $file")
                    }
                    val size = ByteBuffer.wrap(header, 4, 4).order(ByteOrder.LITTLE_ENDIAN).int.toLong() and 0xFFFFFFFFL
                    when (ascii(header, 0)) {
                        "fmt " -> {
                            val fmt = ByteArray(size.toInt()).also { input.readFully(it) }
                            val b = ByteBuffer.wrap(fmt).order(ByteOrder.LITTLE_ENDIAN)
                            channels = b.getShort(2).toInt()
                            rate = b.getInt(4)
                            bits = b.getShort(14).toInt()
                            skipFully(size and 1)
                        }
                        "data" -> {
                            require(channels == 1 && rate == SAMPLE_RATE && bits == 16) { "audioFile must be 16 kHz mono 16-bit" }
                            remaining = size
                            break
                        }
                        else -> skipFully(size + (size and 1))
                    }
                }
            } catch (e: Exception) {
                input.close()
                throw e
            }
        }

        /** Fills [frame] with the next samples; false at the end of the audio. */
        fun read(frame: FloatArray): Boolean {
            if (bytes.size != frame.size * 2) bytes = ByteArray(frame.size * 2)
            if (remaining < bytes.size) return false
            try {
                input.readFully(bytes)
            } catch (e: EOFException) {
                return false
            }
            remaining -= bytes.size
            val samples = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
            for (i in frame.indices) frame[i] = samples.get(i) / 32768f
            return true
        }

        override fun close() = input.close()

        private fun skipFully(n: Long) {
            var left = n
            while (left > 0) {
                val skipped = input.skip(left)
                if (skipped <= 0) {
                    if (input.read() < 0) return
                    left -= 1
                } else {
                    left -= skipped
                }
            }
        }

        private fun ascii(b: ByteArray, at: Int) = String(b, at, 4, Charsets.US_ASCII)
    }

    /** Runs on the audio thread. Turns per-chunk VAD probabilities into utterances. */
    private inner class Segmenter {
        private val chunkMs = SileroVad.CHUNK_SIZE * 1000 / SAMPLE_RATE
        // Recent chunks from before speech onset
        private inner class Chunk(val frame: FloatArray, val prob: Float, val rms: Float)
        private val preRoll = ArrayDeque<Chunk>()
        private val preRollChunks = config.preRollMs / chunkMs
        private val lookBackChunks = maxOf(preRollChunks, LOOK_BACK_MS / chunkMs)

        private var audio = FloatArray(SAMPLE_RATE * 32)
        private var length = 0
        private var active = false
        private var inSpeech = false
        private var speechMs = 0
        // VAD score summed over this utterance's speech chunks: see surelySpeech
        private var speechProbSum = 0f
        private var speechChunks = 0
        private var trailingSilenceMs = 0
        private var segmentId = 0
        private var lastPartialAt = 0L
        private var speechEnd = 0          // audio length right after the last speech chunk
        private var submittedSpeechEnd = -1
        private var vadResetPending = false
        private var position = 0L          // samples of the recording pushed so far

        // A too-short burst (e.g. "ask not" under noise) waiting to be prepended to the next utterance
        private var carry: FloatArray? = null
        private var carrySpeechMs = 0
        private var chunksSinceCarry = 0

        /**
         * Where in [preRoll] the new utterance starts. Normally the last preRollMs.
         *
         * Silero can score real speech near zero: "ask not" in the JFK clip is as loud as its
         * neighbours but scored 0.0-0.4, so it never started an utterance and was lost. TinyASR is
         * the better judge, so when the audio before the onset holds evidence of speech (a weak
         * VAD score, or audio well above the noise floor) the utterance starts there instead. The
         * search walks back from the onset and stops at the first quiet gap of LOOK_BACK_GAP_MS.
         */
        private fun preRollStart(): Int {
            // Empty when speech goes on past maxUtteranceMs: the next utterance starts on the very
            // next chunk (minOf below would throw and kill the audio thread)
            if (preRoll.isEmpty()) return 0
            val default = maxOf(0, preRoll.size - preRollChunks)
            val loud = maxOf(preRoll.minOf { it.rms } * LOUD_OVER_FLOOR, MIN_LOUD_RMS)
            val evidence = preRoll.map { it.prob >= WEAK_SPEECH_PROB || it.rms >= loud }
            var start = default
            for (i in default - 1 downTo 0) {
                // Two chunks in a row: a single click isn't evidence
                if (evidence[i] && evidence[i + 1]) start = i
                else if ((start - i) * chunkMs > LOOK_BACK_GAP_MS) break
            }
            return if (start == default) default else maxOf(0, start - LOOK_BACK_MARGIN_CHUNKS)
        }

        /**
         * True once after an utterance ended on a pause. Silero's recurrent state drifts during a
         * recording: on a vivo V2231, speech after the first utterance scored 0.1-0.5 instead of
         * 0.6-0.95 and whole phrases fell under the threshold. A fresh state per utterance fixed it
         * (windows detected: 22/64 -> 57/68). Not after a max-length cut: speech is still going on.
         */
        fun consumeVadReset(): Boolean = vadResetPending.also { vadResetPending = false }

        fun push(frame: FloatArray, prob: Float) {
            position += frame.size
            if (!active) {
                if (carry != null && ++chunksSinceCarry * chunkMs > config.carryWindowMs) {
                    Log.d(TAG, "Dropped ${carrySpeechMs}ms speech burst (nothing followed)")
                    carry = null
                }
                if (prob >= config.speechThreshold) {
                    active = true
                    inSpeech = true
                    segmentId++
                    length = 0
                    speechMs = 0
                    speechProbSum = 0f
                    speechChunks = 0
                    trailingSilenceMs = 0
                    speechEnd = 0
                    submittedSpeechEnd = -1
                    lastPartialAt = SystemClock.elapsedRealtime()
                    carry?.let {
                        Log.d(TAG, "#$segmentId starts with a carried ${carrySpeechMs}ms burst")
                        append(it)
                        speechMs = carrySpeechMs
                        carry = null
                    }
                    preRoll.drop(preRollStart()).forEach { append(it.frame) }
                    preRoll.clear()
                } else {
                    preRoll.addLast(Chunk(frame.copyOf(), prob, rms(frame)))
                    if (preRoll.size > lookBackChunks) preRoll.removeFirst()
                    return
                }
            }

            append(frame)
            inSpeech = if (inSpeech) prob >= config.silenceThreshold else prob >= config.speechThreshold
            if (inSpeech) {
                speechMs += chunkMs
                speechProbSum += prob
                speechChunks++
                trailingSilenceMs = 0
                speechEnd = length
            } else {
                trailingSilenceMs += chunkMs
            }

            val utteranceMs = length * 1000 / SAMPLE_RATE
            val ended = (trailingSilenceMs >= config.endSilenceMs && speechMs >= config.minUtteranceMs) ||
                trailingSilenceMs >= config.maxHoldSilenceMs ||
                utteranceMs >= config.maxUtteranceMs
            if (ended) {
                vadResetPending = trailingSilenceMs >= config.endSilenceMs
                flush(force = false)
            } else if (workerBusy.get() || finalsOnly()) {
                return
            } else if (!inSpeech && trailingSilenceMs >= config.speculativeSilenceMs &&
                speechMs >= config.minSpeechMs && submittedSpeechEnd != speechEnd
            ) {
                // Speech probably ended: transcribe now instead of waiting out endSilenceMs
                submitted(trimmedEnd(), isFinal = false)
            } else if (config.livePartials && inSpeech &&
                SystemClock.elapsedRealtime() - lastPartialAt >= config.partialIntervalMs &&
                SystemClock.elapsedRealtime() >= nextLivePartialAt
            ) {
                submitted(length, isFinal = false, live = true)
            }
        }

        private var finalsOnlyNow = false
        private var finalsOnlyCheckedAt = 0L

        /**
         * While Android confines the app to its slow cores (in the background, where nobody sees
         * partials), transcribe only finished utterances: a run can't be cancelled, and on a Snapdragon
         * 636 an early one at a mid-sentence pause took 16 s, so the final behind it came 21 s late.
         * The cores are looked up at most twice a second.
         */
        private fun finalsOnly(): Boolean {
            val now = SystemClock.elapsedRealtime()
            if (now - finalsOnlyCheckedAt >= 500) {
                finalsOnlyCheckedAt = now
                finalsOnlyNow = CpuCores.confinedToSlowCores()
            }
            return finalsOnlyNow
        }

        // `live`: a partial during speech
        private fun submitted(end: Int, isFinal: Boolean, live: Boolean = false) {
            lastPartialAt = SystemClock.elapsedRealtime()
            submittedSpeechEnd = speechEnd
            // The utterance's audio ends at `position`: exact for all of it but a carried burst
            submit(segmentId, audio.copyOf(end.coerceIn(1, length)), position - length, isFinal, speechEnd, live, isFinal && surelySpeech())
        }

        /**
         * Enough speech, scored high enough, to ask the engine to try again when it returns no text.
         * On 543 utterances cut from ESC-50 noise, TinyASR's second try without this check invented
         * Hindi for 201; with it, 31 (24 without a second try). It still filled in 7 of the 9
         * noisy Hindi phone calls that had come back empty.
         */
        private fun surelySpeech() =
            speechMs >= RETRY_MIN_SPEECH_MS && speechChunks > 0 && speechProbSum / speechChunks >= RETRY_MIN_PROB

        // Keep ~300ms of the trailing pause; TinyASR doesn't need the rest
        private fun trimmedEnd(): Int =
            speechEnd + minOf(trailingSilenceMs, 300) * SAMPLE_RATE / 1000

        fun flush(force: Boolean) {
            if (!active) return
            active = false
            if (speechMs < config.minSpeechMs) {
                // Too short to transcribe alone. Keep it in case more speech follows; the UI
                // drops any partial it showed for this id
                if (!force) {
                    // All of it, not just up to the last detected speech: the VAD may have
                    // missed the rest of the phrase (see preRollStart)
                    carry = audio.copyOf(length.coerceAtLeast(1))
                    carrySpeechMs = speechMs
                    chunksSinceCarry = 0
                }
                if (config.livePartials) listener.onTranscript(segmentId, "", emptyList(), true, 0, 0, fixedLanguage)
                return
            }
            val end = trimmedEnd()
            submitted(end, isFinal = true)
            if (force) {
                Log.d(TAG, "Flushed trailing utterance #$segmentId on stop")
            } else {
                // The pause after the last detected speech can hold speech the VAD scored low
                // (e.g. the next phrase starting while a short utterance waited out
                // maxHoldSilenceMs). Don't discard it: hand it to the next utterance's look-back
                val chunk = SileroVad.CHUNK_SIZE
                var i = end
                while (i + chunk <= length) {
                    val frame = audio.copyOfRange(i, i + chunk)
                    preRoll.addLast(Chunk(frame, 0f, rms(frame)))
                    i += chunk
                }
                while (preRoll.size > lookBackChunks) preRoll.removeFirst()
            }
        }

        private fun rms(frame: FloatArray): Float {
            var sum = 0.0
            for (x in frame) sum += x * x
            return Math.sqrt(sum / frame.size).toFloat()
        }

        private fun append(frame: FloatArray) {
            if (length + frame.size > audio.size) audio = audio.copyOf(audio.size * 2)
            System.arraycopy(frame, 0, audio, length, frame.size)
            length += frame.size
        }
    }

    // Last result, touched only on the worker thread
    private var cachedId = -1
    private var cachedSpeechEnd = -1
    private var cachedText = ""
    private var cachedWords = emptyList<FileWord>()
    private var cachedLanguage = ""

    // Language detection state, touched only on the worker thread. Detection on a second of audio
    // is unreliable, so an utterance keeps the first language detected with confidence, and
    // utterances detected without confidence fall back to the session's last confident language
    private val candidates = config.languages ?: engine.languages
    private val autoDetect = candidates.size > 1 &&
        (config.language == "auto" || (config.language == null && config.languages != null))
    private val fixedLanguage = when {
        config.language != null && config.language != "auto" -> config.language
        else -> config.languages?.singleOrNull() ?: engine.defaultLanguage
    }
    private var lockedId = -1
    private var lockedLanguage = ""
    private var sessionLanguage: String? = null

    private fun languageFor(segmentId: Int, samples: FloatArray, live: Boolean): String {
        if (!autoDetect) return fixedLanguage
        if (lockedId == segmentId) return lockedLanguage
        // A guess on less than LOCK_LANGUAGE_MS can't lock and is often wrong: mid-speech partials
        // that short show the session's language instead. Speculative runs and finals always detect
        val session = sessionLanguage
        if (live && session != null && samples.size < LOCK_LANGUAGE_MS * SAMPLE_RATE / 1000) return session
        val guess = engine.detectLanguage(samples, candidates) ?: return sessionLanguage ?: candidates.first()
        if (guess.probability < CONFIDENT_LANGUAGE) return sessionLanguage ?: guess.language
        // An early partial can be confidently wrong: only a longer stretch decides for the
        // utterance (and the session)
        if (samples.size >= LOCK_LANGUAGE_MS * SAMPLE_RATE / 1000) {
            lockedId = segmentId
            lockedLanguage = guess.language
            sessionLanguage = guess.language
        }
        return guess.language
    }

    // `start`: where `samples` begin in the recording, in samples
    private fun submit(
        segmentId: Int, samples: FloatArray, start: Long, isFinal: Boolean, speechEnd: Int, live: Boolean, retryIfEmpty: Boolean,
    ) {
        val queuedAt = SystemClock.elapsedRealtime()
        workerBusy.set(true)
        worker.execute {
            workerBusy.set(true)
            val startedAt = SystemClock.elapsedRealtime()
            try {
                // A partial that already covered every speech chunk is as good as a fresh run
                // (unless it found nothing and there is reason to try harder)
                val reuse = isFinal && cachedId == segmentId && cachedSpeechEnd >= speechEnd &&
                    !(retryIfEmpty && cachedText.isEmpty())
                val language = if (reuse) cachedLanguage else languageFor(segmentId, samples, live)
                var text = cachedText
                var words = cachedWords
                if (!reuse) {
                    val found = engine.transcribe(samples, language, config.prompt, retryIfEmpty)
                    text = dropNonSpeech(found.text.trim())
                    val startMs = start * 1000 / SAMPLE_RATE
                    words = if (text.isEmpty()) emptyList()
                        else found.words.map { FileWord(it.text, startMs + it.startMs, startMs + it.endMs) }
                }
                if (live) {
                    val now = SystemClock.elapsedRealtime()
                    nextLivePartialAt = now + (now - startedAt)
                }
                cachedId = segmentId
                cachedSpeechEnd = speechEnd
                cachedText = text
                cachedWords = words
                cachedLanguage = language
                val latency = SystemClock.elapsedRealtime() - queuedAt
                val audioMs = samples.size * 1000 / SAMPLE_RATE
                val kind = if (!isFinal) "partial" else if (reuse) "final(reused)" else "final"
                Log.i(TAG, "#$segmentId $kind audio=${audioMs}ms latency=${latency}ms lang=$language: ${LogText.of(text)}")
                // An early run at a pause is still made without livePartials: the final reuses it
                if (isFinal || config.livePartials) listener.onTranscript(segmentId, text, words, isFinal, audioMs, latency, language)
            } catch (e: Exception) {
                Log.e(TAG, "Transcription failed", e)
                listener.onError(e.message ?: e.toString())
            } finally {
                workerBusy.set(false)
            }
        }
    }

    companion object {
        private const val TAG = "StreamingTranscriber"
        private const val AUDIO_GAP_MS = 1000L     // a frame is 32 ms; longer means audio was lost
        private const val HEARTBEAT_MS = 30_000L
        // tinylid's probability among the candidates; chosen on 560 clips of 3 s, in 7 languages
        private const val CONFIDENT_LANGUAGE = 0.5f
        private const val LOCK_LANGUAGE_MS = 3000
        // How far before speech onset to look for weak speech, and what counts as weak
        private const val LOOK_BACK_MS = 5000
        private const val LOOK_BACK_GAP_MS = 1500
        private const val WEAK_SPEECH_PROB = 0.15f
        // Loud = this many times the quietest recent chunk, and at least MIN_LOUD_RMS
        private const val LOUD_OVER_FLOOR = 3f
        private const val MIN_LOUD_RMS = 0.01f
        private const val LOOK_BACK_MARGIN_CHUNKS = 6 // ~190 ms before the first evidence
        // See surelySpeech
        private const val RETRY_MIN_SPEECH_MS = 1000
        private const val RETRY_MIN_PROB = 0.8f
        const val SAMPLE_RATE = 16000
    }
}
