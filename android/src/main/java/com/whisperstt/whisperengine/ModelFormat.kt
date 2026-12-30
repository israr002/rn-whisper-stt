package com.whisperstt.whisperengine

import java.io.File

/** Model file types, told apart by their first bytes. */
internal enum class ModelFormat {
    WHISPER, TINYASR;

    companion object {
        /** Null when it is neither, or can't be read. */
        fun of(file: File): ModelFormat? = runCatching {
            val head = ByteArray(4)
            if (file.inputStream().use { it.read(head) } != 4) return null
            val magic = String(head, Charsets.ISO_8859_1)
            when {
                // ggml's magic 0x67676d6c, stored little-endian
                magic == "lmgg" -> WHISPER
                // "TZF" and the format version, e.g. "TZF6"
                magic.startsWith("TZF") -> TINYASR
                else -> null
            }
        }.getOrNull()
    }
}
