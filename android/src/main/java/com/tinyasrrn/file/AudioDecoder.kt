package com.tinyasrrn.file

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer

/**
 * Decodes the first audio track of a file to PCM, a block at a time, with the platform's own
 * decoders: whatever MediaExtractor and MediaCodec read on this device (WAV, M4A/AAC, MP3, ...).
 *
 * [source]: an absolute path, a file:// URL, a content:// URI, or a path relative to the app's
 * external files dir. Throws an IOException with a readable reason when it can't be opened.
 */
internal class AudioDecoder(context: Context, source: String) : Closeable {
    private val extractor = MediaExtractor()
    private var codec: MediaCodec? = null // null for a file that already holds PCM
    private var rawBuffer: ByteBuffer? = null
    private val info = MediaCodec.BufferInfo()
    private var inputDone = false
    private var outputDone = false
    private var nextFormat: MediaFormat? = null // a format change, to apply before the next block

    /** Of the block last read. A decoder may change them after the first blocks. */
    var sampleRate = 0
        private set
    var channels = 0
        private set

    /** An AudioFormat.ENCODING_PCM_* value */
    var encoding = AudioFormat.ENCODING_PCM_16BIT
        private set

    /** As the file states it, or -1 */
    var durationMs = -1L
        private set

    /** The block last read: [length] bytes of interleaved PCM. Reused by the next [read]. */
    var bytes = ByteArray(0)
        private set
    var length = 0
        private set

    init {
        try {
            if (source.startsWith("content://")) {
                extractor.setDataSource(context, Uri.parse(source), null)
            } else {
                val file = source.removePrefix("file://").let {
                    if (it.startsWith("/")) File(it) else File(context.getExternalFilesDir(null), it)
                }
                if (!file.isFile) throw IOException("No such file: $file")
                extractor.setDataSource(file.absolutePath)
            }
            val track = (0 until extractor.trackCount).firstOrNull {
                extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
            } ?: throw IOException("The file has no audio track")
            extractor.selectTrack(track)
            val format = extractor.getTrackFormat(track)
            val mime = format.getString(MediaFormat.KEY_MIME)!!
            readFormat(format)
            if (format.containsKey(MediaFormat.KEY_DURATION)) durationMs = format.getLong(MediaFormat.KEY_DURATION) / 1000
            if (mime == MediaFormat.MIMETYPE_AUDIO_RAW) {
                val largest = if (format.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) format.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) else 0
                rawBuffer = ByteBuffer.allocateDirect(maxOf(largest, RAW_BUFFER_BYTES))
            } else {
                codec = MediaCodec.createDecoderByType(mime).also {
                    it.configure(format, null, null, 0)
                    it.start()
                }
            }
        } catch (e: Exception) {
            close()
            throw e as? IOException ?: IOException("Unsupported audio file: ${e.message ?: e.javaClass.simpleName}", e)
        }
    }

    private fun readFormat(format: MediaFormat) {
        sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        encoding = if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
            format.getInteger(MediaFormat.KEY_PCM_ENCODING)
        } else {
            AudioFormat.ENCODING_PCM_16BIT
        }
    }

    /**
     * Reads the next block into [bytes]: as much as the decoder has ready, up to about
     * BLOCK_BYTES. False at the end of the audio.
     */
    fun read(): Boolean {
        val decoder = codec ?: return readRaw()
        length = 0
        nextFormat?.let {
            readFormat(it)
            nextFormat = null
        }
        var idle = 0
        while (!outputDone) {
            var worked = false
            // Every free input buffer is filled, so the decoder works ahead of us. A frame per
            // round trip made a compressed file take twice as long as a WAV.
            while (!inputDone) {
                val index = decoder.dequeueInputBuffer(0)
                if (index < 0) break
                val size = extractor.readSampleData(decoder.getInputBuffer(index)!!, 0)
                if (size < 0) {
                    decoder.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                    inputDone = true
                } else {
                    decoder.queueInputBuffer(index, 0, size, extractor.sampleTime, 0)
                    extractor.advance()
                }
                worked = true
            }
            // Waits only while the block is empty
            val index = decoder.dequeueOutputBuffer(info, if (length > 0) 0 else TIMEOUT_US)
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                // A block has one format: what is already in it goes out first
                if (length > 0) {
                    nextFormat = decoder.outputFormat
                    return true
                }
                readFormat(decoder.outputFormat)
                worked = true
            } else if (index >= 0) {
                if (info.size > 0) {
                    val buffer = decoder.getOutputBuffer(index)!!
                    buffer.position(info.offset)
                    buffer.limit(info.offset + info.size)
                    append(buffer, info.size)
                }
                decoder.releaseOutputBuffer(index, false)
                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outputDone = true
                if (length >= BLOCK_BYTES) return true
                worked = true
            } else if (length > 0) {
                return true
            }
            idle = if (worked) 0 else idle + 1
            if (idle > MAX_IDLE_ROUNDS) throw IOException("The audio decoder stopped responding")
        }
        return length > 0
    }

    /** PCM straight from the file (WAV): no decoder needed. */
    private fun readRaw(): Boolean {
        val buffer = rawBuffer!!
        while (true) {
            buffer.clear()
            val size = extractor.readSampleData(buffer, 0)
            if (size < 0) return false
            extractor.advance()
            if (size == 0) continue
            buffer.position(0)
            buffer.limit(size)
            length = 0
            append(buffer, size)
            return true
        }
    }

    private fun append(buffer: ByteBuffer, size: Int) {
        if (bytes.size < length + size) bytes = bytes.copyOf(maxOf(length + size, 2 * BLOCK_BYTES))
        buffer.get(bytes, length, size)
        length += size
    }

    override fun close() {
        codec?.let {
            runCatching { it.stop() }
            runCatching { it.release() }
        }
        codec = null
        runCatching { extractor.release() }
    }

    private companion object {
        const val TIMEOUT_US = 10_000L
        const val MAX_IDLE_ROUNDS = 1000 // about 10 s without a byte in or out
        const val BLOCK_BYTES = 64 * 1024
        const val RAW_BUFFER_BYTES = 256 * 1024
    }
}
