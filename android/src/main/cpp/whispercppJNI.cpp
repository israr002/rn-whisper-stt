#include <jni.h>
#include <atomic>
#include <cmath>
#include <string>
#include <vector>
#include <android/log.h>

#include "whisper.h"

#define TAG "WhisperCpp"

// A loaded model plus what is derived from its vocabulary once instead of on every run
struct Model {
    whisper_context *ctx;
    // Tokens containing Arabic script, blocked for Hindi (see ArabicScriptTokens)
    std::vector<whisper_token> arabic;
    // Cancelling a run: each nativeTranscribe gets a unique id, and nativeAbort names the id to
    // stop, so a cancel that arrives late can't stop the run after it
    std::atomic<int> runId{0};
    std::atomic<int> abortId{0};
};

static bool AbortRequested(void *userData) {
    auto *model = static_cast<Model *>(userData);
    const int run = model->runId.load();
    return run != 0 && model->abortId.load() == run;
}

// Hindi and Urdu sound almost the same, and Whisper often writes Hindi speech in Urdu (Arabic)
// script even with language "hi". For Hindi, block every token containing an Arabic-script lead
// byte (U+0600-U+06FF is UTF-8 0xD8-0xDB) so the same words come out in Devanagari.
static std::vector<whisper_token> ArabicScriptTokens(struct whisper_context *ctx) {
    std::vector<whisper_token> ids;
    const int n = whisper_n_vocab(ctx);
    for (whisper_token t = 0; t < n; t++) {
        const char *s = whisper_token_to_str(ctx, t);
        for (; s && *s; s++) {
            const unsigned char b = (unsigned char) *s;
            if (b >= 0xD8 && b <= 0xDB) {
                ids.push_back(t);
                break;
            }
        }
    }
    return ids;
}

static void SuppressTokens(struct whisper_context *, struct whisper_state *, const whisper_token_data *, int,
                           float *logits, void *userData) {
    for (whisper_token t : *static_cast<const std::vector<whisper_token> *>(userData)) logits[t] = -INFINITY;
}

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeInit(JNIEnv *env, jobject thiz, jstring modelPath) {
    const char *path = env->GetStringUTFChars(modelPath, nullptr);
    whisper_context_params cparams = whisper_context_default_params();
    cparams.use_gpu = false;
    // Flash attention on the CPU leaks state between runs with different audio_ctx sizes: after a
    // full-window run (a loop retry, or language detection) later reduced-window runs on the same
    // context came out truncated or garbled. Off, reused and fresh contexts give identical text at
    // the same speed (base q8_0, 7 languages, whisper.cpp 1.9.5). iOS has it off too.
    cparams.flash_attn = false;
    whisper_context *ctx = whisper_init_from_file_with_params(path, cparams);
    env->ReleaseStringUTFChars(modelPath, path);
    if (!ctx) {
        __android_log_print(ANDROID_LOG_ERROR, TAG, "Failed to load model");
        return 0;
    }
    auto *model = new Model{ctx, {}};
    if (whisper_is_multilingual(ctx)) model->arabic = ArabicScriptTokens(ctx);
    return reinterpret_cast<jlong>(model);
}

JNIEXPORT void JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeFree(JNIEnv *env, jobject thiz, jlong ptr) {
    auto *model = reinterpret_cast<Model *>(ptr);
    whisper_free(model->ctx);
    delete model;
}

// Returns UTF-8 bytes: NewStringUTF aborts on the partial multibyte tokens whisper can emit.
// `language` must be a concrete code: detection is a separate step (nativeDetectLanguage)
JNIEXPORT jbyteArray JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeTranscribe(JNIEnv *env, jobject thiz, jlong ptr,
                                                                    jfloatArray samples, jint nThreads,
                                                                    jint audioCtx, jint maxTokens, jstring prompt,
                                                                    jstring language, jint runId,
                                                                    jboolean fallback) {
    auto *model = reinterpret_cast<Model *>(ptr);
    whisper_context *ctx = model->ctx;
    model->runId = runId;

    whisper_full_params params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    params.n_threads = nThreads;
    const char *langChars = env->GetStringUTFChars(language, nullptr);
    const std::string lang = langChars;
    env->ReleaseStringUTFChars(language, langChars);
    params.language = lang.c_str();
    if (lang == "hi" && !model->arabic.empty()) {
        params.logits_filter_callback = SuppressTokens;
        params.logits_filter_callback_user_data = &model->arabic;
    }
    params.translate = false;
    params.no_context = true;        // segments are independent utterances
    params.no_timestamps = true;
    params.single_segment = true;
    params.print_progress = false;
    params.print_realtime = false;
    params.print_special = false;
    params.print_timestamps = false;
    params.suppress_blank = true;
    params.suppress_nst = true;      // no "(music)", "[noise]"-style tokens on background noise
    params.audio_ctx = audioCtx;     // 0 = full 30s window
    // On repetitive/low-confidence output (entropy_thold, logprob_thold) re-decode at a higher
    // temperature, at most twice (0.4, 0.8). Only the decoder re-runs. On 140 FLEURS clips this only
    // ever fired for Hindi (small: CER 36.5% -> 34.6%, fewer loops, but Hindi runs ~30% slower and the
    // slowest 2x), so the engine turns it off where a run is already slow
    params.temperature_inc = fallback ? 0.4f : 0.0f;
    params.greedy.best_of = 1;
    params.max_tokens = maxTokens;   // bounds the cost of a repetition loop
    // whisper.cpp polls this during encoding and decoding (runId 0: not cancellable)
    params.abort_callback = AbortRequested;
    params.abort_callback_user_data = model;
    // Vocabulary hint; whisper.cpp adds it after no_context clears the history
    std::string promptText;
    if (prompt) {
        const char *chars = env->GetStringUTFChars(prompt, nullptr);
        promptText = chars;
        env->ReleaseStringUTFChars(prompt, chars);
        params.initial_prompt = promptText.c_str();
    }

    jsize n = env->GetArrayLength(samples);
    jfloat *pcm = env->GetFloatArrayElements(samples, nullptr);
    int rc = whisper_full(ctx, params, pcm, n);
    env->ReleaseFloatArrayElements(samples, pcm, JNI_ABORT);
    if (rc != 0) {
        if (AbortRequested(model)) return nullptr;  // cancelled: no text
        __android_log_print(ANDROID_LOG_ERROR, TAG, "whisper_full failed: %d", rc);
        return env->NewByteArray(0);
    }

    std::string text;
    const int segments = whisper_full_n_segments(ctx);
    for (int i = 0; i < segments; i++) text += whisper_full_get_segment_text(ctx, i);
    jbyteArray out = env->NewByteArray((jsize) text.size());
    env->SetByteArrayRegion(out, 0, (jsize) text.size(), reinterpret_cast<const jbyte *>(text.data()));
    return out;
}

static bool StopBeforeEncoder(struct whisper_context *, struct whisper_state *, void *) { return false; }

// Probability of every language (index = whisper language id), or null on failure.
// whisper_lang_auto_detect encodes with the window (audio_ctx) the last whisper_full left in the
// state, since whisper.cpp has no setter: after a full-window retry that was all 1500 positions,
// ~1.6 s per detection with "small" on a Dimensity 7200. So first run whisper_full with the
// wanted audio_ctx and an encoder_begin_callback that stops it: it computes the mel (needed
// anyway) and stores the window, then returns before encoding. Detection then costs one encoder
// pass over `audioCtx` positions (0 = full window).
JNIEXPORT jfloatArray JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeDetectLanguage(JNIEnv *env, jobject thiz, jlong ptr,
                                                                        jfloatArray samples, jint nThreads,
                                                                        jint audioCtx) {
    whisper_context *ctx = reinterpret_cast<Model *>(ptr)->ctx;
    whisper_full_params params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    params.n_threads = nThreads;
    params.language = "en";  // fixed, so whisper_full doesn't run a detection of its own
    params.audio_ctx = audioCtx;
    params.no_timestamps = true;
    params.print_progress = false;
    params.print_realtime = false;
    params.print_special = false;
    params.print_timestamps = false;
    params.encoder_begin_callback = StopBeforeEncoder;

    jsize n = env->GetArrayLength(samples);
    jfloat *pcm = env->GetFloatArrayElements(samples, nullptr);
    int rc = whisper_full(ctx, params, pcm, n);
    env->ReleaseFloatArrayElements(samples, pcm, JNI_ABORT);
    if (rc != 0) {
        __android_log_print(ANDROID_LOG_ERROR, TAG, "preparing language detection failed: %d", rc);
        return nullptr;
    }

    std::vector<float> probs(whisper_lang_max_id() + 1, 0.0f);
    if (whisper_lang_auto_detect(ctx, 0, nThreads, probs.data()) < 0) {
        __android_log_print(ANDROID_LOG_ERROR, TAG, "language detection failed");
        return nullptr;
    }
    jfloatArray out = env->NewFloatArray((jsize) probs.size());
    env->SetFloatArrayRegion(out, 0, (jsize) probs.size(), probs.data());
    return out;
}

// Stops the run with this id if it's in progress (see Model::runId); no effect on other runs
JNIEXPORT void JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeAbort(JNIEnv *env, jobject thiz, jlong ptr, jint runId) {
    reinterpret_cast<Model *>(ptr)->abortId = runId;
}

JNIEXPORT jboolean JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeIsMultilingual(JNIEnv *env, jobject thiz, jlong ptr) {
    return whisper_is_multilingual(reinterpret_cast<Model *>(ptr)->ctx) != 0;
}

JNIEXPORT jint JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeLanguageId(JNIEnv *env, jobject thiz, jstring code) {
    const char *chars = env->GetStringUTFChars(code, nullptr);
    const int id = whisper_lang_id(chars);
    env->ReleaseStringUTFChars(code, chars);
    return id;
}

JNIEXPORT jstring JNICALL
Java_com_whisperstt_whisperengine_WhisperCppEngine_nativeLanguageCode(JNIEnv *env, jobject thiz, jint id) {
    const char *code = whisper_lang_str(id);
    return code ? env->NewStringUTF(code) : nullptr;
}

} // extern "C"
