package com.whisperstt

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

class DownloadCancelledException : IOException("Download cancelled")

/** An HTTP error status. 5xx, 408 and 429 are worth retrying; other 4xx are not. */
private class HttpStatusException(val code: Int, url: String) : IOException("HTTP $code downloading $url") {
    val retryable get() = code >= 500 || code == 408 || code == 429
}

/**
 * Downloads ggml models into app storage and finds previously downloaded ones.
 *
 * Data goes to `<file>.part` and is renamed only when complete, so an interrupted download is
 * never used. A dropped connection is retried with an HTTP Range request that continues from the
 * bytes already in the .part file; when the retries run out the .part file is kept, so the next
 * download of that file continues it.
 */
class ModelDownloader(context: Context) {
    private val dir = File(context.filesDir, "whisper-models")

    private class Job {
        @Volatile var cancelled = false
        @Volatile var conn: HttpURLConnection? = null
        val lock = Object()
    }

    private val active = ConcurrentHashMap<String, Job>()

    /** A complete, valid model file, or null. */
    fun find(fileName: String): File? = fileFor(fileName).takeIf { it.isFile && isGgml(it) }

    fun delete(fileName: String) {
        fileFor(fileName).delete()
        partFor(fileName).delete()
    }

    /** Cancels a running download of [fileName]; it then throws [DownloadCancelledException]. */
    fun cancel(fileName: String): Boolean {
        val job = active[fileName] ?: return false
        if (job.cancelled) return false
        job.cancelled = true
        job.conn?.disconnect() // unblocks a pending read
        synchronized(job.lock) { job.lock.notifyAll() } // ends a wait between attempts
        return true
    }

    /** Blocking; call off the main thread. [onProgress] is throttled to ~10 updates/s. */
    fun download(url: String, fileName: String, onProgress: (written: Long, total: Long) -> Unit): File {
        val target = fileFor(fileName)
        val part = partFor(fileName)
        dir.mkdirs()
        val job = Job()
        active[fileName] = job
        val startedAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "Downloading $fileName" + if (part.length() > 0) " (continuing from ${part.length()} bytes)" else "")
        try {
            var stalled = 0
            while (true) {
                if (job.cancelled) throw DownloadCancelledException()
                val before = part.length()
                try {
                    attempt(url, part, job, onProgress)
                    break
                } catch (e: IOException) {
                    if (job.cancelled) throw DownloadCancelledException()
                    if (e is HttpStatusException && !e.retryable) {
                        part.delete()
                        throw e
                    }
                    stalled = if (part.length() > before) 0 else stalled + 1
                    if (stalled >= MAX_STALLED_ATTEMPTS) throw e // .part kept for the next call
                    val delayMs = if (stalled == 0) 1_000L else minOf(16_000L, 2_000L shl (stalled - 1))
                    Log.w(TAG, "Download of $fileName interrupted (${e.message}); retrying in ${delayMs / 1000} s " +
                        "from ${part.length()} bytes")
                    synchronized(job.lock) { if (!job.cancelled) job.lock.wait(delayMs) }
                }
            }
            if (!isGgml(part)) {
                part.delete()
                throw IOException("Downloaded file is not a ggml model")
            }
            if (!part.renameTo(target)) throw IOException("Could not move model into place")
            Log.i(TAG, "Downloaded $fileName: ${target.length()} bytes in ${SystemClock.elapsedRealtime() - startedAt} ms")
            return target
        } catch (e: DownloadCancelledException) {
            Log.i(TAG, "Download of $fileName cancelled")
            part.delete()
            throw e
        } finally {
            active.remove(fileName, job)
        }
    }

    /** One HTTP request; continues [part] if it has data and the server supports ranges. */
    private fun attempt(url: String, part: File, job: Job, onProgress: (written: Long, total: Long) -> Unit) {
        val existing = part.length()
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            instanceFollowRedirects = true // Hugging Face redirects to its CDN
            if (existing > 0) setRequestProperty("Range", "bytes=$existing-")
        }
        job.conn = conn
        try {
            if (job.cancelled) throw DownloadCancelledException()
            val append: Boolean
            val total: Long
            when (val code = conn.responseCode) {
                HttpURLConnection.HTTP_PARTIAL -> {
                    Log.i(TAG, "Server continued $url from $existing bytes")
                    append = true
                    // "bytes 1000-2999/3000"
                    total = conn.getHeaderField("Content-Range")?.substringAfterLast('/')?.toLongOrNull()
                        ?: (existing + conn.contentLengthLong)
                }
                HttpURLConnection.HTTP_OK -> { // fresh download, or the server ignored the Range
                    append = false
                    total = conn.contentLengthLong
                }
                416 -> { // range not satisfiable: the .part doesn't match the file, start over
                    part.delete()
                    throw IOException("HTTP 416, restarting the download")
                }
                else -> throw HttpStatusException(code, url)
            }
            var written = if (append) existing else 0L
            var lastReport = 0L
            conn.inputStream.use { input ->
                FileOutputStream(part, append).use { output ->
                    val buffer = ByteArray(256 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        output.write(buffer, 0, n)
                        written += n
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastReport >= 100) {
                            lastReport = now
                            onProgress(written, total)
                        }
                    }
                }
            }
            onProgress(written, total)
            if (total > 0 && written < total) throw IOException("Download incomplete: $written of $total bytes")
            if (total > 0 && written > total) {
                part.delete()
                throw IOException("Download larger than expected: $written of $total bytes")
            }
        } finally {
            job.conn = null
            conn.disconnect()
        }
    }

    private fun fileFor(fileName: String): File {
        require(fileName.isNotEmpty() && !fileName.contains('/') && !fileName.startsWith(".")) {
            "Invalid model file name: $fileName"
        }
        return File(dir, fileName)
    }

    private fun partFor(fileName: String) = File(dir, "${fileFor(fileName).name}.part")

    // whisper.cpp ggml files start with the magic 0x67676d6c, stored little-endian ("lmgg")
    private fun isGgml(file: File): Boolean = runCatching {
        file.inputStream().use { val b = ByteArray(4); it.read(b) == 4 && String(b, Charsets.US_ASCII) == "lmgg" }
    }.getOrDefault(false)

    private companion object {
        const val TAG = "WhisperStt"
        // Attempts in a row that receive no new bytes before giving up (waits 2+4+8 s in between)
        const val MAX_STALLED_ATTEMPTS = 4
    }
}
