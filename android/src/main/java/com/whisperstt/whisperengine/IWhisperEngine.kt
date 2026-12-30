package com.whisperstt.whisperengine

/** Turns one utterance into text: whisper.cpp ([WhisperCppEngine]) or TinyASR ([TinyAsrEngine]). */
interface IWhisperEngine {
    val isInitialized: Boolean

    // Whether it can detect the language: false for Whisper's English-only ".en" models and for TinyASR
    val isMultilingual: Boolean

    // Used when the app doesn't name a language and it can't be detected
    val defaultLanguage: String

    // The loaded model's languages when each recording needs exactly one of them (TinyASR);
    // null for Whisper, whose rules are isMultilingual and supportsLanguage
    val languages: List<String>?

    // Why the last initialize() failed, if the engine knows
    val loadError: String? get() = null

    // Whether transcribeSamples does anything with retryIfEmpty
    val canRetryIfEmpty: Boolean get() = false

    // While Android confines the app to its slow cores (in the background, where nobody sees partials),
    // transcribe only finished utterances. For an engine whose runs can't be cancelled: on a Snapdragon
    // 636 an early run at a mid-sentence pause took 16 s, and the final behind it came 21 s late
    val finalsOnlyOnSlowCores: Boolean get() = false

    // Whether `code` is a language code of the engine ("en", "hi", ...), or "auto" for Whisper
    fun supportsLanguage(code: String): Boolean

    // Absolute path to a model file of this engine
    fun initialize(modelPath: String): Boolean

    /**
     * Spoken language of 16kHz mono PCM. `candidates`: codes to choose from (null = all).
     * `probability` is renormalised over the candidates. Null on failure or when not isMultilingual
     */
    fun detectLanguage(samples: FloatArray, candidates: List<String>? = null): LanguageGuess?

    // 16kHz mono PCM in [-1, 1]; at most 30s is used. `prompt`: vocabulary hint, treated as preceding text
    // (Whisper only). `language`: a code (not "auto": detect first); English-only models always use "en".
    // `runId` (unique, > 0) makes the run cancellable with abort(runId); null when it was cancelled.
    // `retryIfEmpty`: there surely was speech, so try harder before returning no text
    fun transcribeSamples(
        samples: FloatArray,
        prompt: String? = null,
        language: String = "en",
        runId: Int = 0,
        retryIfEmpty: Boolean = false,
    ): String?

    // Stops the transcribeSamples call with this runId if it's in progress; otherwise no effect
    fun abort(runId: Int)

    fun release()
}

data class LanguageGuess(val language: String, val probability: Float)
