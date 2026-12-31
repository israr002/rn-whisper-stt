package com.tinyasrrn

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.GZIPInputStream

class DownloadCancelledException : IOException("Download cancelled")

/** An HTTP error status. 5xx, 408 and 429 are worth retrying; other 4xx are not. */
private class HttpStatusException(val code: Int, url: String) : IOException("HTTP $code downloading $url") {
    val retryable get() = code >= 500 || code == 408 || code == 429
}

/** Writing the file failed (disk full, usually): trying again won't help. */
private class StorageException(cause: IOException) : IOException(cause.message, cause)

/**
 * Downloads TinyASR models into app storage and finds previously downloaded ones.
 *
 * Data goes to `<file>.part` and is renamed only when complete, so an interrupted download is
 * never used. A dropped connection is retried with an HTTP Range request that continues from the
 * bytes already in the .part file; when the retries run out the .part file is kept, so the next
 * download of that file continues it.
 *
 * A gzipped model (TinyASR's are only published that way) is unpacked after the download.
 */
class ModelDownloader(context: Context) {
    private val dir = File(context.filesDir, "tinyasr-models")

    private class Job {
        @Volatile var cancelled = false
        @Volatile var conn: HttpURLConnection? = null
        var finished = false // the model is in place: too late to cancel. Guarded by lock
        val lock = Object()
    }

    private val active = ConcurrentHashMap<String, Job>()

    /** A complete, valid model file, or null. */
    fun find(fileName: String): File? = fileFor(fileName).takeIf { it.isFile && isModel(it) }

    /** TinyASR's files start with "TZF" and the format version, e.g. "TZF6". */
    private fun isModel(file: File): Boolean = runCatching {
        val head = ByteArray(4)
        file.inputStream().use { it.read(head) } == 4 && String(head, Charsets.ISO_8859_1).startsWith("TZF")
    }.getOrDefault(false)

    fun delete(fileName: String) {
        fileFor(fileName).delete()
        partFor(fileName).delete()
        unpackedFor(fileName).delete()
    }

    /** Cancels a running download of [fileName]; it then throws [DownloadCancelledException]. */
    fun cancel(fileName: String): Boolean {
        val job = active[fileName] ?: return false
        synchronized(job.lock) {
            if (job.cancelled || job.finished) return false
            job.cancelled = true
            job.lock.notifyAll() // ends a wait between attempts
        }
        job.conn?.disconnect() // unblocks a pending read
        return true
    }

    /**
     * Blocking; call off the main thread. [onProgress] is throttled to ~10 updates/s and counts the
     * downloaded bytes. [sha256]: expected hash of the download (hex), or null to skip that check.
     */
    fun download(url: String, fileName: String, sha256: String?, onProgress: (written: Long, total: Long) -> Unit): File {
        val target = fileFor(fileName)
        val part = partFor(fileName)
        val unpacked = unpackedFor(fileName)
        val source = URL(url)
        if (source.protocol != "https" && source.protocol != "http") throw IOException("Not an http(s) URL: $url")
        dir.mkdirs()
        unpacked.delete() // left behind if the app was killed while unpacking
        val job = Job()
        active[fileName] = job
        val startedAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "Downloading $fileName" + if (part.length() > 0) " (continuing from ${part.length()} bytes)" else "")
        try {
            var stalled = 0
            var most = part.length()
            while (true) {
                if (job.cancelled) throw DownloadCancelledException()
                try {
                    attempt(source, part, job, onProgress)
                    break
                } catch (e: IOException) {
                    if (job.cancelled) throw DownloadCancelledException()
                    if (e is StorageException) throw e
                    if (e is HttpStatusException && !e.retryable) {
                        part.delete()
                        throw e
                    }
                    // Compared with the most ever received: a server that can't continue a download
                    // starts over each time, and receiving the same bytes again is no progress
                    stalled = if (part.length() > most) 0 else stalled + 1
                    most = maxOf(most, part.length())
                    if (stalled >= MAX_STALLED_ATTEMPTS) throw e // .part kept for the next call
                    val delayMs = if (stalled == 0) 1_000L else minOf(16_000L, 2_000L shl (stalled - 1))
                    Log.w(TAG, "Download of $fileName interrupted (${e.message}); retrying in ${delayMs / 1000} s " +
                        "from ${part.length()} bytes")
                    synchronized(job.lock) { if (!job.cancelled) job.lock.wait(delayMs) }
                }
            }
            if (sha256 != null && !hashOf(part, job).equals(sha256, ignoreCase = true)) {
                part.delete()
                throw IOException("Downloaded file is damaged or not the expected version (SHA-256 mismatch)")
            }
            val model = if (isGzip(part)) unpack(part, unpacked, job) else part
            if (!isModel(model)) {
                model.delete()
                part.delete()
                throw IOException("Downloaded file is not a TinyASR model")
            }
            synchronized(job.lock) {
                if (job.cancelled) throw DownloadCancelledException()
                if (!model.renameTo(target)) {
                    unpacked.delete()
                    throw IOException("Could not move model into place")
                }
                job.finished = true
            }
            part.delete() // the .gz, if it was one
            Log.i(TAG, "Downloaded $fileName: ${target.length()} bytes in ${SystemClock.elapsedRealtime() - startedAt} ms")
            return target
        } catch (e: DownloadCancelledException) {
            Log.i(TAG, "Download of $fileName cancelled")
            part.delete()
            unpacked.delete()
            throw e
        } finally {
            active.remove(fileName, job)
        }
    }

    /** One HTTP request; continues [part] if it has data and the server supports ranges. */
    private fun attempt(url: URL, part: File, job: Job, onProgress: (written: Long, total: Long) -> Unit) {
        val existing = part.length()
        val conn = (url.openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            instanceFollowRedirects = true // Hugging Face redirects to its CDN
            // Android asks for gzip by default and unpacks it unseen: sizes and ranges would be off
            setRequestProperty("Accept-Encoding", "identity")
            if (existing > 0) setRequestProperty("Range", "bytes=$existing-")
        }
        job.conn = conn
        try {
            if (job.cancelled) throw DownloadCancelledException()
            val append: Boolean
            val total: Long
            when (val code = conn.responseCode) {
                HttpURLConnection.HTTP_PARTIAL -> {
                    // "bytes 1000-2999/3000"
                    val range = conn.getHeaderField("Content-Range")
                    if (range?.substringAfter("bytes ")?.substringBefore('-')?.trim()?.toLongOrNull() != existing) {
                        part.delete()
                        throw IOException("Server continued from the wrong place ($range), restarting the download")
                    }
                    Log.i(TAG, "Server continued $url from $existing bytes")
                    append = true
                    total = range.substringAfterLast('/').toLongOrNull()
                        ?: conn.contentLengthLong.let { if (it < 0) -1L else existing + it }
                }
                HttpURLConnection.HTTP_OK -> { // fresh download, or the server ignored the Range
                    append = false
                    total = conn.contentLengthLong
                }
                416 -> { // range not satisfiable
                    // "bytes */3000": nothing was missing, the app was killed between download and rename
                    if (conn.getHeaderField("Content-Range")?.substringAfterLast('/')?.toLongOrNull() == existing) {
                        return onProgress(existing, existing)
                    }
                    part.delete() // it doesn't match the file: start over
                    throw IOException("HTTP 416, restarting the download")
                }
                else -> throw HttpStatusException(code, url.toString())
            }
            var written = if (append) existing else 0L
            var lastReport = 0L
            conn.inputStream.use { input ->
                val out = try { FileOutputStream(part, append) } catch (e: IOException) { throw StorageException(e) }
                out.use { output ->
                    val buffer = ByteArray(256 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        try { output.write(buffer, 0, n) } catch (e: IOException) { throw StorageException(e) }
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
    private fun unpackedFor(fileName: String) = File(dir, "${fileFor(fileName).name}.unpacked")

    private fun isGzip(file: File) = file.inputStream().use { it.read() == 0x1f && it.read() == 0x8b }

    /** Copies [input] to [output] in blocks, stopping if the download is cancelled. */
    private fun copy(input: InputStream, job: Job, output: (ByteArray, Int) -> Unit) {
        val buffer = ByteArray(256 * 1024)
        while (true) {
            if (job.cancelled) throw DownloadCancelledException()
            val n = input.read(buffer)
            if (n < 0) return
            output(buffer, n)
        }
    }

    private fun hashOf(file: File, job: Job): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { copy(it, job) { bytes, n -> digest.update(bytes, 0, n) } }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    /** Unpacks [gz] into [out]; on failure (damaged file, no space) nothing is left behind. */
    private fun unpack(gz: File, out: File, job: Job): File {
        try {
            GZIPInputStream(gz.inputStream(), 64 * 1024).use { input ->
                FileOutputStream(out).use { output -> copy(input, job) { bytes, n -> output.write(bytes, 0, n) } }
            }
            return out
        } catch (e: IOException) {
            out.delete()
            gz.delete() // complete already: keeping it would make the next download ask for bytes past its end
            throw e
        }
    }

    private companion object {
        const val TAG = "TinyAsrRn"
        // Attempts in a row that receive no new bytes before giving up (waits 2+4+8 s in between)
        const val MAX_STALLED_ATTEMPTS = 4
    }
}
