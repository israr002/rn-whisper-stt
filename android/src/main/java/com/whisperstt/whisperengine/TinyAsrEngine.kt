package com.whisperstt.whisperengine

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File

/**
 * TinyASR backend (Apache-2.0, https://github.com/dkaraush/tinyasr).
 *
 * Each utterance goes through its file API. Its own live mode isn't used: it keeps two slow cores
 * busy, and our segmenter already does its job.
 */
class TinyAsrEngine(private val context: Context) : IWhisperEngine {
    @Volatile private var ptr = 0L
    @Volatile override var languages: List<String> = emptyList()
        private set
    @Volatile override var loadError: String? = null
        private set

    override val isInitialized: Boolean get() = ptr != 0L
    override val isMultilingual: Boolean get() = false
    override val defaultLanguage: String get() = languages.firstOrNull() ?: "en"
    override val canRetryIfEmpty: Boolean get() = true
    override val finalsOnlyOnSlowCores: Boolean get() = true

    override fun supportsLanguage(code: String): Boolean = languages.any { it.equals(code, ignoreCase = true) }

    override fun initialize(modelPath: String): Boolean {
        release()
        loadError = null
        if (!File(modelPath).isFile) return false
        if (!libraryLoaded) {
            loadError = "TinyASR isn't included in this build for this device's processor type. Use a Whisper model"
            return false
        }
        // Its loader insists on a voice-detection model file, although we do our own detection.
        // It is read once, so the copy isn't kept
        var vad: File? = null
        try {
            vad = File.createTempFile("tinyasr-vad", ".onnx", context.cacheDir)
            context.assets.open("silero_vad.onnx").use { input -> vad.outputStream().use { input.copyTo(it) } }
            val loaded = nativeLoad(modelPath, vad.absolutePath)
            languages = nativeLanguages(loaded).toList()
            ptr = loaded // last: isInitialized is read on other threads
            // Warm-up: the first run allocates buffers and starts the threads
            val t = SystemClock.elapsedRealtime()
            transcribeSamples(FloatArray(SAMPLE_RATE), null, defaultLanguage, 0, false)
            Log.i(TIMING_TAG, "tinyasr warmup=${SystemClock.elapsedRealtime() - t}ms threads=${CpuCores.threadsForNow()}")
            return true
        } catch (e: Exception) {
            Log.e(TIMING_TAG, "TinyASR could not load the model", e)
            release()
            loadError = e.message
            return false
        } finally {
            vad?.delete()
        }
    }

    override fun detectLanguage(samples: FloatArray, candidates: List<String>?): LanguageGuess? = null

    override fun transcribeSamples(
        samples: FloatArray,
        prompt: String?,
        language: String,
        runId: Int,
        retryIfEmpty: Boolean,
    ): String {
        check(ptr != 0L) { "No model loaded" } // the native code doesn't check
        val t0 = SystemClock.elapsedRealtime()
        val threads = CpuCores.threadsForNow()
        val retried = BooleanArray(1)
        val text = String(nativeTranscribe(ptr, samples, threads, language, retryIfEmpty, retried), Charsets.UTF_8)
        Log.i(TIMING_TAG, "tinyasr audio=${samples.size / 16}ms total=${SystemClock.elapsedRealtime() - t0}ms " +
            "threads=$threads lang=$language" + if (retried[0]) " retried" else "")
        return text
    }

    // TinyASR has no way to stop a run; the longest partial measured was under 1 s on fast cores
    override fun abort(runId: Int) {}

    override fun release() {
        if (ptr != 0L) nativeFree(ptr)
        ptr = 0L
        languages = emptyList()
    }

    private external fun nativeLoad(modelPath: String, vadPath: String): Long
    private external fun nativeFree(ptr: Long)
    private external fun nativeLanguages(ptr: Long): Array<String>
    private external fun nativeTranscribe(ptr: Long, samples: FloatArray, threads: Int, language: String, retryIfEmpty: Boolean, retried: BooleanArray): ByteArray

    companion object {
        private const val TIMING_TAG = "WhisperTiming"
        private const val SAMPLE_RATE = 16000

        // Built only for the processor types that have a library in android/tinyasr (see CMakeLists.txt)
        private val libraryLoaded: Boolean by lazy {
            runCatching { System.loadLibrary("whisperstt_tinyasr") }
                .onFailure { Log.w(TIMING_TAG, "TinyASR library: ${it.message}") }
                .isSuccess
        }
    }
}
