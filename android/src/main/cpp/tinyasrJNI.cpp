#include <jni.h>
#include <string>
#include <vector>

#include "transcribe.h"

struct TinyAsrModel {
    tinyasr_models *models;
    uint32_t threads = 0; // 0: not set yet
};

static void ThrowRuntime(JNIEnv *env, const std::string &message) {
    env->ThrowNew(env->FindClass("java/lang/RuntimeException"), message.c_str());
}

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_whisperstt_whisperengine_TinyAsrEngine_nativeLoad(JNIEnv *env, jobject, jstring modelPath, jstring vadPath) {
    const char *model = env->GetStringUTFChars(modelPath, nullptr);
    const char *vad = env->GetStringUTFChars(vadPath, nullptr);
    char reason[256] = "";
    tinyasr_models *models = tinyasr_load_file(model, vad, reason, sizeof(reason));
    env->ReleaseStringUTFChars(modelPath, model);
    env->ReleaseStringUTFChars(vadPath, vad);
    if (!models) {
        ThrowRuntime(env, reason);
        return 0;
    }
    return reinterpret_cast<jlong>(new TinyAsrModel{models});
}

JNIEXPORT void JNICALL
Java_com_whisperstt_whisperengine_TinyAsrEngine_nativeFree(JNIEnv *, jobject, jlong ptr) {
    auto *model = reinterpret_cast<TinyAsrModel *>(ptr);
    tinyasr_free(model->models);
    delete model;
}

JNIEXPORT jobjectArray JNICALL
Java_com_whisperstt_whisperengine_TinyAsrEngine_nativeLanguages(JNIEnv *env, jobject, jlong ptr) {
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

// UTF-8 text. `retried` (one element) is set to whether the second pass ran
JNIEXPORT jbyteArray JNICALL
Java_com_whisperstt_whisperengine_TinyAsrEngine_nativeTranscribe(
        JNIEnv *env, jobject, jlong ptr, jfloatArray samples, jint threads, jstring language,
        jboolean retryIfEmpty, jbooleanArray retried) {
    auto *model = reinterpret_cast<TinyAsrModel *>(ptr);
    // Setting it starts a new thread pool, so only when it changes
    if (model->threads != (uint32_t) threads) {
        tinyasr_set_threads(model->models, (uint32_t) threads);
        model->threads = (uint32_t) threads;
    }
    const jsize count = env->GetArrayLength(samples);
    std::vector<float> audio((size_t) count);
    env->GetFloatArrayRegion(samples, 0, count, audio.data());
    const char *lang = env->GetStringUTFChars(language, nullptr);
    std::string text, error;
    bool secondPass = false;
    const bool ok = tinyasr_utterance::Transcribe(model->models, audio.data(), audio.size(), lang, retryIfEmpty,
                                                  &text, &secondPass, &error);
    env->ReleaseStringUTFChars(language, lang);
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

}
