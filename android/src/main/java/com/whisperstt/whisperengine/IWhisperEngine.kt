package com.whisperstt.whisperengine

interface IWhisperEngine {
    val isInitialized: Boolean

    // False for the English-only ".en" models
    val isMultilingual: Boolean

    // Whether `code` is a Whisper language code ("en", "hi", ...) or "auto"
    fun supportsLanguage(code: String): Boolean

    // Absolute path to a ggml model file
    fun initialize(modelPath: String): Boolean

    /**
     * Spoken language of 16kHz mono PCM. `candidates`: Whisper codes to choose from (null = all).
     * `probability` is renormalised over the candidates. Null on failure or for English-only models
     */
    fun detectLanguage(samples: FloatArray, candidates: List<String>? = null): LanguageGuess?

    // 16kHz mono PCM in [-1, 1]; at most 30s is used. `prompt`: vocabulary hint, treated as preceding text.
    // `language`: Whisper code (not "auto": detect first); English-only models always use "en".
    // `runId` (unique, > 0) makes the run cancellable with abort(runId); null when it was cancelled
    fun transcribeSamples(samples: FloatArray, prompt: String? = null, language: String = "en", runId: Int = 0): String?

    // Stops the transcribeSamples call with this runId if it's in progress; otherwise no effect
    fun abort(runId: Int)

    fun release()
}

data class LanguageGuess(val language: String, val probability: Float)
