#include <jni.h>
#include <memory>
#include <string>
#include <vector>

#include "detect.h"
#include "file.h"
#include "transcribe.h"
#include "vad.h"

struct TinyAsrModel {
    tinyasr_models *models;
    uint32_t threads = 0; // 0: not set yet
};

static void ThrowRuntime(JNIEnv *env, const std::string &message) {
    env->ThrowNew(env->FindClass("java/lang/RuntimeException"), message.c_str());
}

static std::string ToString(JNIEnv *env, jstring value) {
    const char *chars = env->GetStringUTFChars(value, nullptr);
    std::string out = chars;
    env->ReleaseStringUTFChars(value, chars);
    return out;
}

static std::vector<uint8_t> ToBytes(JNIEnv *env, jbyteArray value) {
    std::vector<uint8_t> out((size_t) env->GetArrayLength(value));
    env->GetByteArrayRegion(value, 0, (jsize) out.size(), reinterpret_cast<jbyte *>(out.data()));
    return out;
}

static std::vector<float> ToFloats(JNIEnv *env, jfloatArray value) {
    std::vector<float> out((size_t) env->GetArrayLength(value));
    env->GetFloatArrayRegion(value, 0, (jsize) out.size(), out.data());
    return out;
}

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeLoad(JNIEnv *env, jobject, jstring modelPath, jstring vadPath) {
    char reason[256] = "";
    tinyasr_models *models = tinyasr_load_file(ToString(env, modelPath).c_str(), ToString(env, vadPath).c_str(),
                                              reason, sizeof(reason));
    if (!models) {
        ThrowRuntime(env, reason);
        return 0;
    }
    return reinterpret_cast<jlong>(new TinyAsrModel{models});
}

JNIEXPORT void JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFree(JNIEnv *, jobject, jlong ptr) {
    auto *model = reinterpret_cast<TinyAsrModel *>(ptr);
    tinyasr_free(model->models);
    delete model;
}

JNIEXPORT jobjectArray JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeLanguages(JNIEnv *env, jobject, jlong ptr) {
    const auto *models = reinterpret_cast<TinyAsrModel *>(ptr)->models;
    const uint32_t n = tinyasr_lang_count(models);
    jobjectArray out = env->NewObjectArray((jsize) n, env->FindClass("java/lang/String"), nullptr);
    for (uint32_t i = 0; i < n; i++) {
        jstring code = env->NewStringUTF(tinyasr_lang(models, i));
        env->SetObjectArrayElement(out, (jsize) i, code);
        env->DeleteLocalRef(code);
    }
    return out;
}

// `hint`: UTF-8. Returns UTF-8: the text, then startMs, endMs and text of each word, separated by tabs.
// `retried` (one element) is set to whether the second pass ran
JNIEXPORT jbyteArray JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeTranscribe(
        JNIEnv *env, jobject, jlong ptr, jfloatArray samples, jint threads, jstring language,
        jbyteArray hint, jboolean retryIfEmpty, jbooleanArray retried) {
    auto *model = reinterpret_cast<TinyAsrModel *>(ptr);
    // Setting it starts a new thread pool, so only when it changes
    if (model->threads != (uint32_t) threads) {
        tinyasr_set_threads(model->models, (uint32_t) threads);
        model->threads = (uint32_t) threads;
    }
    const std::vector<float> audio = ToFloats(env, samples);
    const std::vector<uint8_t> hintBytes = ToBytes(env, hint);
    std::string text, error;
    std::vector<tinyasr_utterance::Word> words;
    bool secondPass = false;
    const bool ok = tinyasr_utterance::Transcribe(model->models, audio.data(), audio.size(), ToString(env, language).c_str(),
                                                  std::string(hintBytes.begin(), hintBytes.end()), retryIfEmpty,
                                                  &text, &words, &secondPass, &error);
    if (!ok) {
        ThrowRuntime(env, error);
        return nullptr;
    }
    const jboolean flag = secondPass;
    env->SetBooleanArrayRegion(retried, 0, 1, &flag);
    // Text has no tabs: control characters became spaces
    for (const auto &word : words) {
        text += '\t' + std::to_string(llround(word.start * 1000)) + '\t' + std::to_string(llround(word.end * 1000)) +
                '\t' + word.text;
    }
    // Bytes, not NewStringUTF: that takes modified UTF-8
    jbyteArray out = env->NewByteArray((jsize) text.size());
    env->SetByteArrayRegion(out, 0, (jsize) text.size(), reinterpret_cast<const jbyte *>(text.data()));
    return out;
}

// --- Language detection (tinylid) ---

// 0 if `model` isn't valid
JNIEXPORT jlong JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeLoadDetector(JNIEnv *env, jobject, jbyteArray model, jint threads) {
    const std::vector<uint8_t> bytes = ToBytes(env, model);
    TinylidModel *detector = tinylid_load(bytes.data(), bytes.size());
    if (detector) tinylid_set_threads(detector, (uint32_t) threads);
    return reinterpret_cast<jlong>(detector);
}

JNIEXPORT void JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFreeDetector(JNIEnv *, jobject, jlong ptr) {
    tinylid_free(reinterpret_cast<TinylidModel *>(ptr));
}

// The code, or null. `probability` has one element
JNIEXPORT jstring JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeDetect(
        JNIEnv *env, jobject, jlong ptr, jfloatArray samples, jstring candidates, jfloatArray probability) {
    const std::vector<float> audio = ToFloats(env, samples);
    float p = 0;
    const std::string code = tinyasr_language::Detect(reinterpret_cast<TinylidModel *>(ptr), audio.data(), audio.size(),
                                                      ToString(env, candidates).c_str(), &p);
    env->SetFloatArrayRegion(probability, 0, 1, &p);
    return code.empty() ? nullptr : env->NewStringUTF(code.c_str());
}

// --- A whole recording (file.h) ---

struct Recording {
    std::unique_ptr<tinyasr_recording::Resampler> resampler;
    std::vector<float> mono;    // one block of decoded audio, at its own sample rate
    std::vector<float> pending; // 16 kHz, not given to TinyASR yet
    tinyasr_recording::Job job;
};

JNIEXPORT jlong JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFileNew(JNIEnv *, jobject) {
    return reinterpret_cast<jlong>(new Recording());
}

JNIEXPORT void JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFileFree(JNIEnv *, jobject, jlong ptr) {
    delete reinterpret_cast<Recording *>(ptr);
}

// Decoded audio: interleaved PCM, `encoding` an AudioFormat.ENCODING_PCM_* value. Returns how many
// 16 kHz samples wait for nativeFileRun
JNIEXPORT jint JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFileFeed(
        JNIEnv *env, jobject, jlong ptr, jbyteArray bytes, jint length, jint sampleRate, jint channels, jint encoding) {
    auto *recording = reinterpret_cast<Recording *>(ptr);
    if (sampleRate < 1000 || sampleRate > 768000 || channels < 1 || channels > 64 || length < 0 ||
        length > env->GetArrayLength(bytes)) {
        ThrowRuntime(env, "Unsupported audio: " + std::to_string(sampleRate) + " Hz, " + std::to_string(channels) + " channels");
        return 0;
    }
    recording->mono.clear();
    void *data = env->GetPrimitiveArrayCritical(bytes, nullptr);
    if (!data) return 0; // out of memory: an exception is pending
    const bool known = tinyasr_recording::PcmToMono(static_cast<const uint8_t *>(data), (size_t) length, channels,
                                                    encoding, &recording->mono);
    env->ReleasePrimitiveArrayCritical(bytes, data, JNI_ABORT);
    if (!known) {
        ThrowRuntime(env, "Unsupported audio: PCM encoding " + std::to_string(encoding));
        return 0;
    }
    // A decoder may change its output format after the first blocks
    if (!recording->resampler || recording->resampler->inputRate() != sampleRate) {
        if (recording->resampler) recording->resampler->Flush(&recording->pending);
        recording->resampler = std::make_unique<tinyasr_recording::Resampler>(sampleRate);
    }
    recording->resampler->Process(recording->mono.data(), recording->mono.size(), &recording->pending);
    return (jint) recording->pending.size();
}

// The language of the audio fed so far: the code, or null. `probability` has one element
JNIEXPORT jstring JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFileDetect(
        JNIEnv *env, jobject, jlong ptr, jlong detector, jstring candidates, jfloatArray probability) {
    const auto *recording = reinterpret_cast<Recording *>(ptr);
    float p = 0;
    const std::string code = tinyasr_recording::DetectLanguage(
            reinterpret_cast<TinylidModel *>(detector), recording->pending.data(), recording->pending.size(),
            ToString(env, candidates).c_str(), &p);
    env->SetFloatArrayRegion(probability, 0, 1, &p);
    return code.empty() ? nullptr : env->NewStringUTF(code.c_str());
}

// `hint`: UTF-8
JNIEXPORT void JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFileStart(
        JNIEnv *env, jobject, jlong ptr, jlong modelPtr, jint threads, jstring language, jbyteArray hint) {
    auto *recording = reinterpret_cast<Recording *>(ptr);
    auto *model = reinterpret_cast<TinyAsrModel *>(modelPtr);
    if (model->threads != (uint32_t) threads) {
        tinyasr_set_threads(model->models, (uint32_t) threads);
        model->threads = (uint32_t) threads;
    }
    const std::vector<uint8_t> hintBytes = ToBytes(env, hint);
    std::string error;
    if (!recording->job.Start(model->models, ToString(env, language).c_str(),
                              std::string(hintBytes.begin(), hintBytes.end()), &error)) {
        ThrowRuntime(env, error);
    }
}

// Gives the waiting audio to TinyASR; with `finish`, also ends the recording. Returns the pieces of
// text that are now complete, as UTF-8 lines "startMs\tendMs\ttext\n", or null when there are none
JNIEXPORT jbyteArray JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFileRun(JNIEnv *env, jobject, jlong ptr, jboolean finish) {
    auto *recording = reinterpret_cast<Recording *>(ptr);
    if (!recording->job.started()) {
        ThrowRuntime(env, "The recording wasn't started");
        return nullptr;
    }
    std::vector<tinyasr_recording::Segment> segments;
    if (finish && recording->resampler) recording->resampler->Flush(&recording->pending);
    recording->job.Push(recording->pending.data(), recording->pending.size(), &segments);
    recording->pending.clear();
    if (finish) recording->job.Finish(&segments);
    if (segments.empty()) return nullptr;
    std::string lines;
    for (const auto &segment : segments) {
        lines += std::to_string(llround(segment.start * 1000)) + '\t' + std::to_string(llround(segment.end * 1000)) +
                 '\t' + segment.text;
        // Then its words, three fields each. Text has no tabs: control characters became spaces
        for (const auto &word : segment.words) {
            lines += '\t' + std::to_string(llround(word.start * 1000)) + '\t' + std::to_string(llround(word.end * 1000)) +
                     '\t' + word.text;
        }
        lines += '\n';
    }
    // Bytes, not NewStringUTF: that takes modified UTF-8
    jbyteArray out = env->NewByteArray((jsize) lines.size());
    env->SetByteArrayRegion(out, 0, (jsize) lines.size(), reinterpret_cast<const jbyte *>(lines.data()));
    return out;
}

// 16 kHz samples given to TinyASR so far
JNIEXPORT jlong JNICALL
Java_com_tinyasrrn_engine_TinyAsrEngine_nativeFilePushed(JNIEnv *, jobject, jlong ptr) {
    return (jlong) reinterpret_cast<Recording *>(ptr)->job.pushed();
}

// --- Voice activity detection (Silero, run by TinyASR) ---

// 0 if `onnx` isn't valid
JNIEXPORT jlong JNICALL
Java_com_tinyasrrn_vad_SileroVad_nativeNew(JNIEnv *env, jobject, jbyteArray onnx) {
    const std::vector<uint8_t> bytes = ToBytes(env, onnx);
    return reinterpret_cast<jlong>(tinyasr_vad_new(bytes.data(), bytes.size()));
}

// `chunk`: 512 samples, which the caller checks
JNIEXPORT jfloat JNICALL
Java_com_tinyasrrn_vad_SileroVad_nativeProcess(JNIEnv *env, jobject, jlong ptr, jfloatArray chunk) {
    float samples[512];
    env->GetFloatArrayRegion(chunk, 0, 512, samples);
    return tinyasr_vad_process(reinterpret_cast<tinyasr_vad *>(ptr), samples);
}

JNIEXPORT void JNICALL
Java_com_tinyasrrn_vad_SileroVad_nativeReset(JNIEnv *, jobject, jlong ptr) {
    tinyasr_vad_reset(reinterpret_cast<tinyasr_vad *>(ptr));
}

JNIEXPORT void JNICALL
Java_com_tinyasrrn_vad_SileroVad_nativeFree(JNIEnv *, jobject, jlong ptr) {
    tinyasr_vad_free(reinterpret_cast<tinyasr_vad *>(ptr));
}

}
