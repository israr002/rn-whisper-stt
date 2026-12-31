package com.tinyasrrn.vad

import android.content.Context

/**
 * Silero VAD v5 (MIT, https://github.com/snakers4/silero-vad) for 16kHz audio, run by TinyASR.
 * Feed consecutive [CHUNK_SIZE]-sample chunks; returns speech probability per chunk.
 * Not thread-safe: call from the audio thread only. Its native code is in the library that
 * TinyAsrEngine loads, so a model must have been loaded before.
 */
class SileroVad(context: Context) : AutoCloseable {
    private var ptr = nativeNew(context.assets.open("silero_vad.onnx").use { it.readBytes() })

    init {
        check(ptr != 0L) { "Could not load the voice detection model" }
    }

    fun reset() {
        if (ptr != 0L) nativeReset(ptr)
    }

    fun process(chunk: FloatArray): Float {
        require(chunk.size == CHUNK_SIZE) { "Silero VAD needs $CHUNK_SIZE samples, got ${chunk.size}" }
        check(ptr != 0L) { "Already closed" }
        return nativeProcess(ptr, chunk)
    }

    override fun close() {
        if (ptr != 0L) nativeFree(ptr)
        ptr = 0L
    }

    private external fun nativeNew(onnx: ByteArray): Long
    private external fun nativeProcess(ptr: Long, chunk: FloatArray): Float
    private external fun nativeReset(ptr: Long)
    private external fun nativeFree(ptr: Long)

    companion object {
        const val CHUNK_SIZE = 512 // 32ms
    }
}
