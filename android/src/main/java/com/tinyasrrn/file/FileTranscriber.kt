package com.tinyasrrn.file

import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.tinyasrrn.engine.FileSegment
import com.tinyasrrn.engine.TinyAsrEngine
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

/** The file can't be read as audio. */
class FileInputException(message: String, cause: Throwable? = null) : Exception(message, cause)

class FileCancelledException : Exception("File transcription cancelled")

/**
 * Transcribes a recorded file faster than it was spoken: it is decoded a block at a time on a thread of its own, brought to
 * 16 kHz mono and handed to TinyASR's file mode, which finds the speech and the sentences itself.
 * Neither the file nor its audio is ever held in memory as a whole.
 *
 * [language]: a code, "auto" or null; [languages]: the candidates for "auto", as for a recording.
 */
class FileTranscriber(
    private val context: Context,
    private val engine: TinyAsrEngine,
    private val path: String,
    language: String?,
    languages: List<String>?,
    private val prompt: String?,
    private val listener: Listener,
) {
    interface Listener {
        /** [progress]: 0..1 of the file, or -1 when its length isn't known. [segment]: new text, if any. */
        fun onProgress(progress: Double, positionMs: Long, segment: FileSegment?)
    }

    class Result(
        val segments: List<FileSegment>,
        val language: String,
        val audioMs: Long,
        val elapsedMs: Long,
    ) {
        val text: String get() = segments.joinToString(" ") { it.text }
    }

    // The same rules as StreamingTranscriber's
    private val candidates = languages ?: engine.languages
    private val autoDetect = candidates.size > 1 && (language == "auto" || (language == null && languages != null))
    private val fixedLanguage = when {
        language != null && language != "auto" -> language
        else -> languages?.singleOrNull() ?: engine.defaultLanguage
    }

    private val cancelled = AtomicBoolean(false)

    /** From any thread: [run] then throws FileCancelledException within a few seconds of audio. */
    fun cancel() = cancelled.set(true)

    /**
     * On the engine's worker thread. Throws FileInputException for a file that can't be read,
     * FileCancelledException after [cancel], and whatever the engine throws.
     */
    fun run(): Result {
        val t0 = SystemClock.elapsedRealtime()
        val decoder = try {
            DecodeAhead(AudioDecoder(context, path))
        } catch (e: IOException) {
            throw FileInputException(e.message ?: "Could not open the file", e)
        }
        val file = engine.fileOpen()
        try {
            val segments = ArrayList<FileSegment>()
            var language = fixedLanguage
            var started = false
            var lastProgress = 0L

            fun report(newSegments: List<FileSegment>, done: Boolean) {
                val positionMs = engine.filePushed(file) * 1000 / SAMPLE_RATE
                val progress = when {
                    done -> 1.0
                    decoder.durationMs > 0 -> (positionMs.toDouble() / decoder.durationMs).coerceAtMost(1.0)
                    else -> -1.0
                }
                val now = SystemClock.elapsedRealtime()
                if (newSegments.isEmpty() && !done && now - lastProgress < PROGRESS_INTERVAL_MS) return
                lastProgress = now
                if (newSegments.isEmpty()) listener.onProgress(progress, positionMs, null)
                newSegments.forEach { listener.onProgress(progress, positionMs, it) }
            }

            fun start() {
                if (autoDetect) {
                    language = engine.fileDetectLanguage(file, candidates)?.language
                        ?.takeIf { engine.supportsLanguage(it) } ?: candidates.first()
                }
                engine.fileStart(file, language, prompt)
                started = true
            }

            fun transcribe(finish: Boolean) {
                val newSegments = engine.fileRun(file, finish)
                segments += newSegments
                report(newSegments, finish)
            }

            while (true) {
                if (cancelled.get()) throw FileCancelledException()
                val waiting = try {
                    val block = decoder.next() ?: break
                    engine.fileFeed(file, block.bytes, block.bytes.size, block.sampleRate, block.channels, block.encoding)
                } catch (e: Exception) {
                    throw FileInputException(e.message ?: "Could not decode the file", e)
                }
                // "auto" first collects enough of the start to tell the language from
                if (!started && waiting >= (if (autoDetect) HEAD_SAMPLES else PUSH_SAMPLES)) start()
                if (started && waiting >= PUSH_SAMPLES) transcribe(finish = false)
            }
            if (cancelled.get()) throw FileCancelledException()
            if (!started) start()
            transcribe(finish = true)
            val audioMs = engine.filePushed(file) * 1000 / SAMPLE_RATE
            if (audioMs == 0L) throw FileInputException("The file has no audio")
            val elapsedMs = SystemClock.elapsedRealtime() - t0
            Log.i(TAG, "file audio=${audioMs}ms total=${elapsedMs}ms lang=$language segments=${segments.size}")
            return Result(segments, language, audioMs, elapsedMs)
        } finally {
            engine.fileClose(file)
            decoder.close()
        }
    }

    private companion object {
        const val TAG = "TinyAsrTiming"
        const val SAMPLE_RATE = 16000
        // As kPushSamples and kHeadSamples in cpp/tinyasr/file.h
        const val PUSH_SAMPLES = 2 * SAMPLE_RATE
        const val HEAD_SAMPLES = 30 * SAMPLE_RATE
        const val PROGRESS_INTERVAL_MS = 250L
    }
}
