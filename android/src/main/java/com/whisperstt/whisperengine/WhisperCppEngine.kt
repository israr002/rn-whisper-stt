package com.whisperstt.whisperengine

import android.os.Build
import android.os.SystemClock
import android.util.Log
import com.whisperstt.LogText
import java.io.File

/**
 * whisper.cpp backend. Unlike the TFLite graph (fixed 30s input), the encoder can run on
 * just the audio we have via audio_ctx, which is where most of the speedup comes from.
 */
class WhisperCppEngine(
    // Extra encoder positions beyond the audio; too tight a window makes whisper loop or drop words
    private val audioCtxPadding: Int = 64,
    // Short utterances loop most often with a tight window; never go below this (256 ≈ 5s)
    private val minAudioCtx: Int = 256,
) : IWhisperEngine {
    @Volatile private var ctx = 0L
    // Measured run time per encoder position; 0 = not measured yet
    @Volatile private var msPerPosition = 0.0
    override val isInitialized: Boolean get() = ctx != 0L
    override val isMultilingual: Boolean get() = ctx != 0L && nativeIsMultilingual(ctx)

    override fun supportsLanguage(code: String): Boolean = code == "auto" || nativeLanguageId(code) >= 0

    override fun initialize(modelPath: String): Boolean {
        release()
        if (!File(modelPath).isFile) return false
        ctx = nativeInit(modelPath)
        if (ctx == 0L) return false

        // Warm-up: first run allocates compute buffers
        val t = SystemClock.elapsedRealtime()
        transcribeSamples(FloatArray(SAMPLE_RATE))
        Log.i(TIMING_TAG, "warmup=${SystemClock.elapsedRealtime() - t}ms threads=${threadsForNow()}")
        return true
    }

    override fun detectLanguage(samples: FloatArray, candidates: List<String>?): LanguageGuess? {
        if (!isMultilingual) return null
        val t0 = SystemClock.elapsedRealtime()
        // The first DETECT_MAX_MS are plenty to tell languages apart, and keep the cost bounded.
        // The encoder window covers just that audio (as for transcription): in testing on 33
        // FLEURS clips, as accurate as the full 30 s window and ~9x cheaper on 3 s of speech
        val audio = if (samples.size > DETECT_MAX_SAMPLES) samples.copyOf(DETECT_MAX_SAMPLES) else samples
        val audioCtx = (audio.size / 320 + audioCtxPadding).coerceIn(minAudioCtx, MAX_AUDIO_CTX)
        val probs = nativeDetectLanguage(ctx, audio, threadsForNow(), audioCtx) ?: return null
        val ids = candidates?.map { nativeLanguageId(it) }?.filter { it in probs.indices }
            ?.takeIf { it.isNotEmpty() } ?: probs.indices.toList()
        val best = ids.maxBy { probs[it] }
        val total = ids.sumOf { probs[it].toDouble() }.toFloat()
        val code = nativeLanguageCode(best) ?: return null
        val guess = LanguageGuess(code, if (total > 0f) probs[best] / total else 0f)
        Log.i(TIMING_TAG, "detect audio=${audio.size / 16}ms audio_ctx=$audioCtx total=${SystemClock.elapsedRealtime() - t0}ms -> $guess")
        return guess
    }

    override fun transcribeSamples(samples: FloatArray, prompt: String?, language: String, runId: Int): String? {
        // English-only models have no language tokens: anything but "en" would fail
        val lang = if (!isMultilingual || language == "auto") "en" else language
        // A reduced audio_ctx occasionally sends the decoder into a repetition loop;
        // retry with progressively wider windows, then the full one, while that is affordable.
        // Multilingual models used to get the full window always: the reduced one produced text
        // unrelated to the audio, but that was flash attention leaking state between runs (now off,
        // see whispercppJNI.cpp). With a known language the reduced window matched the full one.
        // Encoder positions: one per 2 mel frames = one per 320 samples; 1500 = 30s
        var lastText: String? = null
        for (audioCtx in listOf(audioCtxPadding, audioCtxPadding * 4).map {
            (samples.size / 320 + it).coerceIn(minAudioCtx, MAX_AUDIO_CTX)
        } + 0) {
            lastText?.let { loop ->
                // Retrying: skip it when this device would take too long; a late transcript backs
                // up every utterance after it
                val estimateMs = msPerPosition * (if (audioCtx == 0) MAX_AUDIO_CTX else audioCtx)
                if (estimateMs > MAX_RETRY_MS) {
                    val cut = cutLoop(loop, samples.size)
                    Log.w(TIMING_TAG, "retry with audio_ctx=$audioCtx skipped (about ${estimateMs.toInt()}ms), cut: ${LogText.of(cut)}")
                    return cut
                }
            }
            val text = run(samples, audioCtx, prompt, lang, runId) ?: return null
            if (!looksLikeLoop(text, samples.size)) return text
            if (audioCtx == 0) return cutLoop(text, samples.size) // even the full window looped
            // Usually the decoder transcribed everything, then started over from the beginning.
            // Cutting the restart costs nothing; the wider retries cost up to ~4 s with base.en
            // on a Dimensity 7200 and recovered the same text (25 of 27 loops on LibriSpeech)
            trimRestart(text)?.takeIf { !looksLikeLoop(it, samples.size) }?.let {
                Log.i(TIMING_TAG, "repetition trimmed: ${LogText.of(it)}")
                return it
            }
            Log.w(TIMING_TAG, "repetition with audio_ctx=$audioCtx, retrying: ${LogText.of(text)}")
            lastText = text
        }
        return lastText ?: ""
    }

    /**
     * Best-effort text for a loop that is too expensive to retry: cut where the repetition begins
     * (keeping the first occurrence of a back-to-back phrase, or up to the second occurrence of a
     * phrase that appears 3+ times), then drop words beyond what the audio length can hold.
     */
    private fun cutLoop(text: String, nSamples: Int): String {
        val w = splitWords(text)
        val n = w.words.size
        var cut = n
        lengths@ for (len in 1..n / 2) {
            var i = 0
            while (i + 2 * len <= n && i + len < cut) {
                if (w.weight(i, i + len) >= 3f && w.words.subList(i, i + len) == w.words.subList(i + len, i + 2 * len)) {
                    cut = i + len
                    continue@lengths
                }
                i++
            }
        }
        for (len in 1..12) {
            val seen = HashMap<List<String>, MutableList<Int>>()
            var i = 0
            while (i + len <= n) { // whole text: the 3rd copy may lie past an earlier cut
                val weight = w.weight(i, i + len)
                if (weight >= 3f && weight <= 6f) {
                    val at = seen.getOrPut(w.words.subList(i, i + len)) { mutableListOf() }
                    at.add(i)
                    if (at.size >= 3) {
                        cut = minOf(cut, at[1])
                        break
                    }
                }
                i++
            }
        }
        val maxWeight = 6f + nSamples * 5f / SAMPLE_RATE
        while (cut > 0 && w.weight(0, cut) > maxWeight) cut--
        if (cut == n) return text
        return if (cut == 0) "" else text.substring(0, w.starts[cut]).trimEnd(' ', ',')
    }

    /**
     * If the text after some word repeats the opening words (worth at least 3 words), i.e. the
     * decoder restarted the transcript, returns the text before the restart; else null. The last
     * word may be cut short (max_tokens stops the decoder mid-word).
     */
    private fun trimRestart(text: String): String? {
        val w = splitWords(text)
        val n = w.words.size
        for (k in 1 until n) {
            if (w.weight(0, k) < 3f || w.weight(k, n) < 3f) continue
            val m = n - k
            val restarts = (0 until m).all { i ->
                w.words[k + i] == w.words[i] || (i == m - 1 && w.words[i].startsWith(w.words[k + i]))
            }
            if (restarts) return text.substring(0, w.starts[k]).trimEnd(' ', ',')
        }
        return null
    }

    // Null when cancelled (see abort)
    private fun run(samples: FloatArray, audioCtx: Int, prompt: String?, language: String, runId: Int): String? {
        val t0 = SystemClock.elapsedRealtime()
        // English: ~3 words/s of speech is ~4 tokens/s; 6/s plus slack leaves room for fast talkers.
        // Other scripts take more tokens per word (e.g. Devanagari), so allow 10/s
        val maxTokens = 16 + samples.size * (if (language == "en") 6 else 10) / SAMPLE_RATE
        val threads = threadsForNow()
        // Temperature fallback re-decodes bad output up to twice; skip it where this run alone is
        // already predicted to be slow (a Hindi pass took 22 s on a Snapdragon 636)
        val estimateMs = msPerPosition * (if (audioCtx == 0) MAX_AUDIO_CTX else audioCtx)
        val fallback = estimateMs <= MAX_RETRY_MS
        val bytes = nativeTranscribe(ctx, samples, threads, audioCtx, maxTokens, prompt?.takeIf { it.isNotBlank() }, language, runId, fallback)
        if (bytes == null) {
            Log.i(TIMING_TAG, "audio=${samples.size / 16}ms cancelled after ${SystemClock.elapsedRealtime() - t0}ms")
            return null
        }
        val text = String(bytes, Charsets.UTF_8)
        val elapsed = SystemClock.elapsedRealtime() - t0
        Log.i(TIMING_TAG, "audio=${samples.size / 16}ms total=${elapsed}ms audio_ctx=$audioCtx threads=$threads lang=$language" +
            if (fallback) "" else " fallback=off")
        // Smoothed cost per encoder position, for deciding whether a loop retry is affordable
        val sample = elapsed.toDouble() / (if (audioCtx == 0) MAX_AUDIO_CTX else audioCtx)
        msPerPosition = if (msPerPosition == 0.0) sample else 0.7 * msPerPosition + 0.3 * sample
        return text
    }

    // Too many words for the audio length, a phrase worth 3+ words repeated back to back,
    // or a phrase worth 3-6 words repeated 3+ times anywhere
    private fun looksLikeLoop(text: String, nSamples: Int): Boolean {
        val w = splitWords(text)
        val n = w.words.size
        if (w.weight(0, n) > 6f + nSamples * 5f / SAMPLE_RATE) return true
        for (len in 1..n / 2) {
            for (i in 0..n - 2 * len) {
                if (w.weight(i, i + len) < 3f) continue
                if (w.words.subList(i, i + len) == w.words.subList(i + len, i + 2 * len)) return true
            }
        }
        for (len in 1..12) {
            val counts = HashMap<List<String>, Int>()
            for (i in 0..n - len) {
                val weight = w.weight(i, i + len)
                if (weight < 3f || weight > 6f) continue
                val gram = w.words.subList(i, i + len)
                val c = (counts[gram] ?: 0) + 1
                if (c >= 3) return true
                counts[gram] = c
            }
        }
        return false
    }

    /** Words of [text], their start indices, and prefix sums of their weights (see [splitWords]) */
    private class Words(val words: List<String>, val starts: List<Int>, private val sum: List<Float>) {
        fun weight(from: Int, to: Int) = sum[to] - sum[from]
    }

    /**
     * Runs of letters/digits/apostrophes; each character of a script written without spaces
     * (Chinese, Japanese kana, Thai, Lao, Khmer, Myanmar) is its own word weighted 1/2, since about
     * two carry what one English word does. Without this a whole Chinese sentence was one "word"
     * and its loops went unnoticed. Same rules as WSTEngine.mm on iOS.
     */
    private fun splitWords(text: String): Words {
        val words = ArrayList<String>()
        val starts = ArrayList<Int>()
        val sum = arrayListOf(0f)
        val word = StringBuilder()
        fun flush() {
            if (word.isEmpty()) return
            words.add(word.toString()); sum.add(sum.last() + 1f); word.setLength(0)
        }
        var i = 0
        while (i < text.length) {
            val c = text.codePointAt(i)
            val len = Character.charCount(c)
            when {
                isSeparator(c) -> flush()
                isUnspacedScript(c) -> {
                    flush()
                    starts.add(i); words.add(text.substring(i, i + len)); sum.add(sum.last() + 0.5f)
                }
                else -> {
                    if (word.isEmpty()) starts.add(i)
                    if (c < 0x80) word.append(Character.toLowerCase(c.toChar())) else word.appendCodePoint(c)
                }
            }
            i += len
        }
        flush()
        return Words(words, starts, sum)
    }

    private fun isUnspacedScript(c: Int) =
        c in 0x3040..0x30FF || c in 0x3400..0x4DBF || c in 0x4E00..0x9FFF || c in 0xF900..0xFAFF ||
            c in 0x0E00..0x0EFF || c in 0x1780..0x17FF || c in 0x1000..0x109F

    // ASCII except letters/digits/apostrophe, Latin-1 and general punctuation, CJK and fullwidth
    // punctuation, Devanagari danda, Arabic comma/semicolon/question mark/full stop
    private fun isSeparator(c: Int): Boolean {
        if (c < 0x80) return !(c.toChar().isLetterOrDigit()) && c != '\''.code
        return c in 0xA0..0xBF || c in 0x2000..0x206F || c in 0x3000..0x303F || c in 0xFF00..0xFF0F ||
            c in 0xFF1A..0xFF20 || c == 0x0964 || c == 0x0965 || c == 0x060C || c == 0x061B ||
            c == 0x061F || c == 0x06D4
    }

    override fun abort(runId: Int) {
        if (ctx != 0L && runId > 0) nativeAbort(ctx, runId)
    }

    override fun release() {
        if (ctx != 0L) nativeFree(ctx)
        ctx = 0L
    }

    private external fun nativeInit(modelPath: String): Long
    private external fun nativeFree(ptr: Long)
    private external fun nativeTranscribe(ptr: Long, samples: FloatArray, nThreads: Int, audioCtx: Int, maxTokens: Int, prompt: String?, language: String, runId: Int, fallback: Boolean): ByteArray?
    private external fun nativeAbort(ptr: Long, runId: Int)
    private external fun nativeIsMultilingual(ptr: Long): Boolean
    private external fun nativeLanguageId(code: String): Int
    private external fun nativeLanguageCode(id: Int): String?
    private external fun nativeDetectLanguage(ptr: Long, samples: FloatArray, nThreads: Int, audioCtx: Int): FloatArray?

    companion object {
        private const val TIMING_TAG = "WhisperTiming"
        private const val SAMPLE_RATE = 16000
        private const val MAX_AUDIO_CTX = 1500
        private const val DETECT_MAX_SAMPLES = 10 * SAMPLE_RATE
        // Extra work is only paid for where it is cheap: a loop retry predicted to take longer
        // than this is skipped and the loop cut instead (cutLoop), and a run predicted to take
        // longer gets no temperature fallback. Both took 15-23 s on a Snapdragon 636, long enough
        // to back up every utterance after them
        private const val MAX_RETRY_MS = 3000.0

        // Max frequency per core; cores above the slowest tier count as "fast"
        private val coreMaxFreq: Map<Int, Long> by lazy {
            (0 until Runtime.getRuntime().availableProcessors()).mapNotNull { cpu ->
                File("/sys/devices/system/cpu/cpu$cpu/cpufreq/cpuinfo_max_freq")
                    .takeIf { it.canRead() }?.readText()?.trim()?.toLongOrNull()?.let { cpu to it }
            }.toMap()
        }

        /**
         * Thread count for the next run, from the cores this process may use *right now*.
         * In the foreground: one thread per fast core (adding LITTLE cores stalls the pool).
         * Some OEMs (e.g. vivo's h-background cpuset) confine background apps to LITTLE cores
         * even with a foreground service; then spread the work over up to 4 of them instead.
         */
        fun threadsForNow(): Int {
            if (coreMaxFreq.isEmpty()) return 4
            val allowed = allowedCores() ?: coreMaxFreq.keys
            val slowest = coreMaxFreq.values.min()
            val fastAllowed = allowed.count { (coreMaxFreq[it] ?: slowest) > slowest }
            return if (fastAllowed > 0) fastAllowed.coerceAtMost(4) else allowed.size.coerceIn(1, 4)
        }

        // Cpus_allowed_list reflects the cpuset Android moves the process into, e.g. "0-5"
        private fun allowedCores(): Set<Int>? = runCatching {
            val line = File("/proc/self/status").readLines().first { it.startsWith("Cpus_allowed_list:") }
            line.substringAfter(':').trim().split(',').flatMap { part ->
                val (lo, hi) = part.split('-').let { it[0].toInt() to (it.getOrNull(1)?.toInt() ?: it[0].toInt()) }
                (lo..hi).toList()
            }.toSet()
        }.getOrNull()

        // Which native build is loaded: "fp16" (dot-product + fp16 arithmetic) or "baseline"
        var nativeVariant = "baseline"
            private set

        // The fp16 build uses ARMv8.2 instructions that SIGILL on older cores (Cortex-A53/A72/A73).
        // Every core must have them: the scheduler can move the thread to any core.
        private fun cpuHasFp16DotProd(): Boolean = runCatching {
            if (Build.SUPPORTED_ABIS.firstOrNull() != "arm64-v8a") return false
            val features = File("/proc/cpuinfo").readLines().filter { it.startsWith("Features") }
            features.isNotEmpty() && features.all { line ->
                val flags = line.substringAfter(':').trim().split(Regex("\\s+")).toSet()
                "asimddp" in flags && "asimdhp" in flags
            }
        }.getOrDefault(false)

        init {
            nativeVariant = if (cpuHasFp16DotProd() &&
                runCatching { System.loadLibrary("whisperstt_fp16") }.isSuccess) {
                "fp16"
            } else {
                System.loadLibrary("whisperstt")
                "baseline"
            }
            Log.i(TIMING_TAG, "native library: $nativeVariant")
        }
    }
}
