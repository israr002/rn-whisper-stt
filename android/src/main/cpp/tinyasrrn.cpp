#include <jni.h>
#include <string>
#include <vector>

#include "detect.h"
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

// `hint`: UTF-8. Returns UTF-8 text. `retried` (one element) is set to whether the second pass ran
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
    bool secondPass = false;
    const bool ok = tinyasr_utterance::Transcribe(model->models, audio.data(), audio.size(), ToString(env, language).c_str(),
                                                  std::string(hintBytes.begin(), hintBytes.end()), retryIfEmpty,
                                                  &text, &secondPass, &error);
    if (!ok) {
        ThrowRuntime(env, error);
        return nullptr;
    }
    const jboolean flag = secondPass;
    env->SetBooleanArrayRegion(retried, 0, 1, &flag);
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
