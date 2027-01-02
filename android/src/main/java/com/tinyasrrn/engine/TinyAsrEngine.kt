package com.tinyasrrn.engine

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File

data class LanguageGuess(val language: String, val probability: Float)

/** A piece of a recording's text (a sentence, or part of a long one) and where it is in the recording. */
data class FileSegment(val text: String, val startMs: Long, val endMs: Long, val words: List<FileWord> = emptyList())

/** A word and when it is spoken: in the file, or from the start of an utterance's audio. */
data class FileWord(val text: String, val startMs: Long, val endMs: Long)

/** What [TinyAsrEngine.transcribe] found in an utterance. */
class Utterance(val text: String, val words: List<FileWord>)

/**
 * Turns one utterance into text with TinyASR (Apache-2.0, https://github.com/dkaraush/tinyasr), and
 * tells its language with tinylid, which is part of it.
 *
 * Each utterance goes through its file API. Its own live mode isn't used: it keeps two slow cores
 * busy, and our segmenter already does its job.
 *
 * Not thread-safe: use from the worker thread, except the properties.
 */
class TinyAsrEngine(private val context: Context) {
    @Volatile private var ptr = 0L
    private var detector = 0L // loaded when first needed

    /** Codes the loaded model can transcribe, its main one first. */
    @Volatile var languages: List<String> = emptyList()
        private set

    /** Why the last [initialize] failed, if known. */
    @Volatile var loadError: String? = null
        private set

    val isInitialized: Boolean get() = ptr != 0L

    /** Used when the app names no language. */
    val defaultLanguage: String get() = languages.firstOrNull() ?: "en"

    fun supportsLanguage(code: String): Boolean = languages.any { it.equals(code, ignoreCase = true) }

    /** [code] as the model spells it ("zh-hans": "zh-Hans"), which is what transcripts report. Others unchanged. */
    fun modelCode(code: String): String = languages.firstOrNull { it.equals(code, ignoreCase = true) } ?: code

    /** [modelPath]: absolute path of an unpacked .tzf file. */
    fun initialize(modelPath: String): Boolean {
        release()
        loadError = null
        if (!File(modelPath).isFile) {
            loadError = "no such file"
            return false
        }
        if (!libraryLoaded) {
            loadError = "TinyASR isn't included in this build for this device's processor type"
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
            transcribe(FloatArray(SAMPLE_RATE), defaultLanguage)
            Log.i(TIMING_TAG, "warmup=${SystemClock.elapsedRealtime() - t}ms threads=${CpuCores.threadsForNow()}")
            return true
        } catch (e: Exception) {
            Log.e(TIMING_TAG, "Could not load the model", e)
            release()
            loadError = e.message
            return false
        } finally {
            vad?.delete()
        }
    }

    /**
     * Which of [candidates] is spoken in 16kHz mono PCM. The likeliest one is returned even when it is
     * none of them: `probability` is then low. Null when it can't tell at all.
     */
    fun detectLanguage(samples: FloatArray, candidates: List<String>): LanguageGuess? {
        val t0 = SystemClock.elapsedRealtime()
        if (!loadDetector()) return null
        val probability = FloatArray(1)
        val code = nativeDetect(detector, samples, candidates.joinToString(","), probability)
        Log.i(TIMING_TAG, "language=$code p=${"%.2f".format(probability[0])} audio=${samples.size / 16}ms " +
            "total=${SystemClock.elapsedRealtime() - t0}ms")
        return code?.let { LanguageGuess(it, probability[0]) }
    }

    /**
     * 16kHz mono PCM in [-1, 1]. [hint]: names and terms to prefer. [retryIfEmpty]: there surely was
     * speech, so try harder before returning no text. A run can't be stopped.
     */
    fun transcribe(samples: FloatArray, language: String, hint: String? = null, retryIfEmpty: Boolean = false): Utterance {
        check(ptr != 0L) { "No model loaded" } // the native code doesn't check
        val t0 = SystemClock.elapsedRealtime()
        val threads = CpuCores.threadsForNow()
        val retried = BooleanArray(1)
        // The text, then startMs, endMs and text of each word
        val fields = String(
            nativeTranscribe(ptr, samples, threads, language, hint.orEmpty().toByteArray(), retryIfEmpty, retried),
            Charsets.UTF_8,
        ).split('\t')
        val words = (1 until fields.size - 2 step 3).map { i -> FileWord(fields[i + 2], fields[i].toLong(), fields[i + 1].toLong()) }
        Log.i(TIMING_TAG, "audio=${samples.size / 16}ms total=${SystemClock.elapsedRealtime() - t0}ms " +
            "threads=$threads lang=$language" + if (retried[0]) " retried" else "")
        return Utterance(fields[0], words)
    }

    private fun loadDetector(): Boolean {
        if (detector == 0L) {
            detector = nativeLoadDetector(context.assets.open("tinylid.bin").use { it.readBytes() }, CpuCores.threadsForNow())
            if (detector == 0L) Log.e(TIMING_TAG, "Could not load the language detection model")
        }
        return detector != 0L
    }

    // --- A whole recording, fed as it is decoded (see FileTranscriber). One at a time. ---

    /** A recording to feed; end it with [fileClose]. */
    fun fileOpen(): Long = nativeFileNew()

    /**
     * Decoded audio: [length] bytes of interleaved PCM, [encoding] an AudioFormat.ENCODING_PCM_* value.
     * Returns how many 16 kHz samples now wait for [fileRun]. Throws for audio it can't read.
     */
    fun fileFeed(file: Long, bytes: ByteArray, length: Int, sampleRate: Int, channels: Int, encoding: Int): Int =
        nativeFileFeed(file, bytes, length, sampleRate, channels, encoding)

    /** Which of [candidates] is spoken in the audio fed so far: call before [fileStart]. */
    fun fileDetectLanguage(file: Long, candidates: List<String>): LanguageGuess? {
        if (!loadDetector()) return null
        val t0 = SystemClock.elapsedRealtime()
        val probability = FloatArray(1)
        val code = nativeFileDetect(file, detector, candidates.joinToString(","), probability)
        Log.i(TIMING_TAG, "file language=$code p=${"%.2f".format(probability[0])} total=${SystemClock.elapsedRealtime() - t0}ms")
        return code?.let { LanguageGuess(it, probability[0]) }
    }

    /** [language]: one code of the model. [hint]: names and terms to prefer. Throws if TinyASR refuses. */
    fun fileStart(file: Long, language: String, hint: String?) {
        check(ptr != 0L) { "No model loaded" } // the native code doesn't check
        nativeFileStart(file, ptr, CpuCores.threadsForNow(), language, hint.orEmpty().toByteArray())
    }

    /**
     * Transcribes the audio fed since the last call; with [finish], to the end of the recording.
     * Returns the pieces of text that are now complete.
     */
    fun fileRun(file: Long, finish: Boolean): List<FileSegment> {
        val lines = nativeFileRun(file, finish) ?: return emptyList()
        return String(lines, Charsets.UTF_8).lineSequence().filter { it.isNotEmpty() }.map {
            // startMs, endMs, text, then the same three for each word
            val fields = it.split('\t')
            val words = (3 until fields.size - 2 step 3).map { i -> FileWord(fields[i + 2], fields[i].toLong(), fields[i + 1].toLong()) }
            FileSegment(fields[2], fields[0].toLong(), fields[1].toLong(), words)
        }.toList()
    }

    /** 16 kHz samples transcribed or waiting inside TinyASR. */
    fun filePushed(file: Long): Long = nativeFilePushed(file)

    fun fileClose(file: Long) = nativeFileFree(file)

    fun release() {
        if (ptr != 0L) nativeFree(ptr)
        ptr = 0L
        if (detector != 0L) nativeFreeDetector(detector)
        detector = 0L
        languages = emptyList()
    }

    private external fun nativeLoad(modelPath: String, vadPath: String): Long
    private external fun nativeFree(ptr: Long)
    private external fun nativeLanguages(ptr: Long): Array<String>
    private external fun nativeTranscribe(
        ptr: Long, samples: FloatArray, threads: Int, language: String, hint: ByteArray, retryIfEmpty: Boolean, retried: BooleanArray,
    ): ByteArray
    private external fun nativeLoadDetector(model: ByteArray, threads: Int): Long
    private external fun nativeFreeDetector(ptr: Long)
    private external fun nativeFileNew(): Long
    private external fun nativeFileFree(file: Long)
    private external fun nativeFileFeed(file: Long, bytes: ByteArray, length: Int, sampleRate: Int, channels: Int, encoding: Int): Int
    private external fun nativeFileDetect(file: Long, detector: Long, candidates: String, probability: FloatArray): String?
    private external fun nativeFileStart(file: Long, ptr: Long, threads: Int, language: String, hint: ByteArray)
    private external fun nativeFileRun(file: Long, finish: Boolean): ByteArray?
    private external fun nativeFilePushed(file: Long): Long
    private external fun nativeDetect(ptr: Long, samples: FloatArray, candidates: String, probability: FloatArray): String?

    companion object {
        private const val TIMING_TAG = "TinyAsrTiming"
        private const val SAMPLE_RATE = 16000

        private val libraryLoaded: Boolean by lazy {
            runCatching { System.loadLibrary("tinyasrrn") }
                .onFailure { Log.w(TIMING_TAG, "Native library: ${it.message}") }
                .isSuccess
        }
    }
}
