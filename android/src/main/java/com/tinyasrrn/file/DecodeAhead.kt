package com.tinyasrrn.file

import android.os.SystemClock
import android.util.Log
import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue

/**
 * Runs an [AudioDecoder] on its own thread, a few blocks ahead of the reader, so that decoding
 * and transcribing overlap. The queue is short: a long file is still never held in memory.
 */
internal class DecodeAhead(private val decoder: AudioDecoder) : Closeable {
    class Block(val bytes: ByteArray, val sampleRate: Int, val channels: Int, val encoding: Int)

    private class Failure(val error: Throwable)

    private val queue = ArrayBlockingQueue<Any>(QUEUE_BLOCKS)

    @Volatile
    private var closed = false

    private val thread = Thread({
        try {
            var spent = 0L
            var blocks = 0
            while (!closed) {
                val t = SystemClock.elapsedRealtime()
                val more = decoder.read()
                spent += SystemClock.elapsedRealtime() - t
                if (!more) break
                blocks++
                queue.put(Block(decoder.bytes.copyOf(decoder.length), decoder.sampleRate, decoder.channels, decoder.encoding))
            }
            Log.i("TinyAsrTiming", "decode=${spent}ms blocks=$blocks")
            queue.put(END)
        } catch (e: InterruptedException) {
            // closed
        } catch (e: Throwable) {
            if (!closed) runCatching { queue.put(Failure(e)) }
        }
    }, "TinyAsrDecode").apply { start() }

    val durationMs: Long get() = decoder.durationMs

    /** The next block, or null at the end of the audio. Throws what the decoder threw. */
    fun next(): Block? = when (val item = queue.take()) {
        is Block -> item
        is Failure -> throw item.error
        else -> null
    }

    /** Stops the thread, then closes the decoder. */
    override fun close() {
        closed = true
        thread.interrupt()
        runCatching { thread.join() }
        decoder.close()
    }

    private companion object {
        val END = Any()
        const val QUEUE_BLOCKS = 16 // about 1 MB of audio
    }
}
