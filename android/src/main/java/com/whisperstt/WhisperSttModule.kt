package com.whisperstt

import android.Manifest
import android.app.ActivityManager
import android.content.pm.PackageManager
import android.util.Log
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.core.PermissionAwareActivity
import com.whisperstt.recorder.RecordingService
import com.whisperstt.recorder.StreamingTranscriber
import com.whisperstt.whisperengine.IWhisperEngine
import com.whisperstt.whisperengine.ModelFormat
import com.whisperstt.whisperengine.TinyAsrEngine
import com.whisperstt.whisperengine.WhisperCppEngine
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

private const val LOG_TAG = "WhisperStt"

class WhisperSttModule(reactContext: ReactApplicationContext) :
  NativeWhisperSttSpec(reactContext) {

  // Replaced (on the worker) when a model of the other engine is loaded
  @Volatile private var engine: IWhisperEngine = WhisperCppEngine()
  // Loads and releases not finished yet. Recording can't start meanwhile: it would hold on to an
  // engine that is about to be freed
  private val engineChanges = AtomicInteger(0)
  private val models = ModelDownloader(reactContext)

  // Single thread: model init, then every transcription job, strictly in order
  private val worker = Executors.newSingleThreadExecutor { Thread(it, "WhisperWorker") }
  // Separate so a download never delays transcription
  private val downloads = Executors.newSingleThreadExecutor { Thread(it, "WhisperDownload") }

  @Volatile private var transcriber: StreamingTranscriber? = null
  // The last stopRecording(), while it still transcribes the end of the recording
  @Volatile private var stopping: Thread? = null
  private var usingService = false
  private val finalSegments = sortedMapOf<Int, String>()

  override fun getName(): String = NAME

  // --- Models ---------------------------------------------------------------------------------

  override fun downloadModel(url: String, fileName: String, sha256: String?, promise: Promise) {
    downloads.execute {
      try {
        val file = models.find(fileName) ?: models.download(url, fileName, sha256) { written, total ->
          emit(EVENT_DOWNLOAD_PROGRESS, Arguments.createMap().apply {
            putString("fileName", fileName)
            putDouble("bytesWritten", written.toDouble())
            putDouble("totalBytes", total.toDouble())
            putDouble("progress", if (total > 0) written.toDouble() / total else -1.0)
          })
        }
        promise.resolve(file.absolutePath)
      } catch (e: DownloadCancelledException) {
        promise.reject(E_CANCELLED, "Download cancelled", e)
      } catch (e: Exception) {
        Log.e(LOG_TAG, "Download failed", e)
        promise.reject(E_DOWNLOAD, e.message ?: "Download failed", e)
      }
    }
  }

  // Not on the downloads executor: the download it cancels is running there
  override fun cancelDownload(fileName: String, promise: Promise) {
    promise.resolve(models.cancel(fileName))
  }

  override fun getModelPath(fileName: String, promise: Promise) {
    downloads.execute { promise.resolve(models.find(fileName)?.absolutePath) }
  }

  override fun deleteModel(fileName: String, promise: Promise) {
    models.cancel(fileName)
    downloads.execute {
      models.delete(fileName)
      promise.resolve(null)
    }
  }

  // --- Engine ---------------------------------------------------------------------------------

  override fun loadModel(modelPath: String, promise: Promise) {
    if (transcriber != null) return promise.reject(E_ALREADY_RECORDING, "Stop recording before loading a model")
    changeEngine(promise) {
      val next = engineFor(modelPath)
      if (next !== engine) engine.release() // before loading, so both models are never in memory
      engine = next
      if (next.initialize(modelPath)) {
        promise.resolve(null)
      } else {
        promise.reject(E_MODEL, "Failed to load model at $modelPath" + (next.loadError?.let { ": $it" } ?: ""))
      }
    }
  }

  /** The engine for this model file, reusing the current one when it fits. */
  private fun engineFor(modelPath: String): IWhisperEngine {
    val current = engine
    return if (ModelFormat.of(File(modelPath)) == ModelFormat.TINYASR) {
      current as? TinyAsrEngine ?: TinyAsrEngine(reactApplicationContext)
    } else {
      current as? WhisperCppEngine ?: WhisperCppEngine()
    }
  }

  override fun isInitialized(): Boolean = engine.isInitialized

  override fun releaseModel(promise: Promise) {
    if (transcriber != null) return promise.reject(E_ALREADY_RECORDING, "Stop recording before releasing the model")
    changeEngine(promise) {
      engine.release()
      promise.resolve(null)
    }
  }

  /** Runs [change] on the worker, after a stopRecording() that is still finishing. */
  private fun changeEngine(promise: Promise, change: () -> Unit) {
    engineChanges.incrementAndGet()
    val job = Runnable {
      try {
        change()
      } catch (e: Exception) {
        Log.e(LOG_TAG, "Changing the model failed", e)
        promise.reject(E_MODEL, e.message ?: "Failed to change the model", e)
      } finally {
        engineChanges.decrementAndGet()
      }
    }
    val finishing = stopping?.takeIf { it.isAlive } ?: return worker.execute(job)
    // Not on the worker: stopRecording() waits for it
    Thread {
      finishing.join()
      runCatching { worker.execute(job) } // the module may be gone by now
    }.start()
  }

  // --- Recording ------------------------------------------------------------------------------

  override fun startRecording(options: ReadableMap, promise: Promise) {
    if (engineChanges.get() > 0) {
      return promise.reject(E_NOT_INITIALIZED, "The model is still loading: wait for init() to finish before startRecording()")
    }
    val engine = engine
    if (!engine.isInitialized) return promise.reject(E_NOT_INITIALIZED, "Call init() before startRecording()")
    if (transcriber != null) return promise.reject(E_ALREADY_RECORDING, "Already recording")
    val audioFile = options.string("audioFile")?.takeIf { it.isNotBlank() }
    if (audioFile == null && ContextCompat.checkSelfPermission(reactApplicationContext, Manifest.permission.RECORD_AUDIO)
      != PackageManager.PERMISSION_GRANTED
    ) {
      return promise.reject(E_PERMISSION, "RECORD_AUDIO permission not granted")
    }

    // `language` may be "auto"; `languages` (the candidates for detection) must be real codes
    val language = languageOption(options)
    val candidates = languagesOption(options).orEmpty()
    languageProblem(engine, language, candidates)?.let { (code, message) -> return promise.reject(code, message) }

    // Android 14+ refuses a microphone foreground service without RECORD_AUDIO (only possible here
    // with audioFile) or while the app is in the background; the refusal is thrown inside the
    // service on the main thread, so it must be avoided up front rather than caught here.
    usingService = (options.bool("foregroundService") ?: true) && hasMicPermission()
    if (usingService) {
      if (!isAppInForeground()) {
        return promise.reject(
          E_RECORDING,
          "startRecording() must be called while the app is in the foreground: Android does not allow " +
            "starting the microphone from the background. Recording then continues in the background.",
        )
      }
      RecordingService.onStartFailed = { reason ->
        listener.onError("The recording service could not start, so recording stops if the app leaves the foreground: $reason")
      }
      try {
        RecordingService.start(
          reactApplicationContext,
          options.string("notificationTitle"),
          options.string("notificationText"),
        )
      } catch (e: Exception) {
        // e.g. ForegroundServiceStartNotAllowedException when called from the background
        return promise.reject(E_RECORDING, "Could not start the recording service: ${e.message}", e)
      }
    }

    synchronized(finalSegments) { finalSegments.clear() }
    transcriber = StreamingTranscriber(reactApplicationContext, engine, worker, listener, configFrom(options))
      .also { it.start() }
    Log.d(LOG_TAG, "Recording started")
    promise.resolve(null)
  }

  override fun stopRecording(promise: Promise) {
    val t = transcriber ?: return promise.resolve("")
    transcriber = null
    stopping = Thread {
      try {
        t.stop()
        val text = synchronized(finalSegments) { finalSegments.values.filter { it.isNotEmpty() }.joinToString(" ") }
        promise.resolve(text)
      } catch (e: Exception) {
        promise.reject(E_RECORDING, e.message ?: "Failed to stop recording", e)
      } finally {
        if (usingService) RecordingService.stop(reactApplicationContext)
      }
    }.also { it.start() }
  }

  override fun isRecording(): Boolean = transcriber != null

  override fun requestMicrophonePermission(promise: Promise) {
    val permission = Manifest.permission.RECORD_AUDIO
    if (ContextCompat.checkSelfPermission(reactApplicationContext, permission) == PackageManager.PERMISSION_GRANTED) {
      return promise.resolve(true)
    }
    val activity = reactApplicationContext.currentActivity as? PermissionAwareActivity
      ?: return promise.reject(E_PERMISSION, "No activity to request the microphone permission from")
    activity.requestPermissions(arrayOf(permission), PERMISSION_REQUEST_CODE) { requestCode, _, results ->
      if (requestCode != PERMISSION_REQUEST_CODE) return@requestPermissions false
      promise.resolve(results.firstOrNull() == PackageManager.PERMISSION_GRANTED)
      true
    }
  }

  // Required by NativeEventEmitter
  override fun addListener(eventName: String) {}
  override fun removeListeners(count: Double) {}

  private val listener = object : StreamingTranscriber.Listener {
    override fun onTranscript(segmentId: Int, text: String, isFinal: Boolean, audioMs: Int, latencyMs: Long, language: String) {
      if (isFinal) synchronized(finalSegments) { finalSegments[segmentId] = text }
      emit(EVENT_TRANSCRIPT, Arguments.createMap().apply {
        putInt("id", segmentId)
        putString("text", text)
        putBoolean("isFinal", isFinal)
        putInt("audioMs", audioMs)
        putDouble("latencyMs", latencyMs.toDouble())
        putString("language", language)
      })
    }

    override fun onError(message: String) {
      emit(EVENT_ERROR, Arguments.createMap().apply {
        putString("code", E_RECORDING)
        putString("message", message)
      })
    }

    override fun onStateChange(state: String) {
      emit(EVENT_RECORDING_STATE, Arguments.createMap().apply { putString("state", state) })
    }
  }

  private fun configFrom(o: ReadableMap): StreamingTranscriber.Config {
    val d = StreamingTranscriber.Config()
    return d.copy(
      speechThreshold = o.number("speechThreshold")?.toFloat() ?: d.speechThreshold,
      silenceThreshold = o.number("silenceThreshold")?.toFloat() ?: d.silenceThreshold,
      endSilenceMs = o.number("endSilenceMs")?.toInt() ?: d.endSilenceMs,
      minUtteranceMs = o.number("minUtteranceMs")?.toInt() ?: d.minUtteranceMs,
      maxUtteranceMs = o.number("maxUtteranceMs")?.toInt()?.coerceAtMost(29_000) ?: d.maxUtteranceMs,
      preRollMs = o.number("preRollMs")?.toInt() ?: d.preRollMs,
      livePartials = o.bool("livePartials") ?: d.livePartials,
      partialIntervalMs = o.number("partialIntervalMs")?.toInt() ?: d.partialIntervalMs,
      prompt = o.string("prompt")?.takeIf { it.isNotBlank() },
      language = languageOption(o),
      languages = languagesOption(o),
      audioFile = o.string("audioFile")?.takeIf { it.isNotBlank() },
    )
  }

  private fun hasMicPermission() =
    ContextCompat.checkSelfPermission(reactApplicationContext, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED

  /** A visible activity: what Android requires to start a microphone foreground service. */
  private fun isAppInForeground(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
  }

  /** Why the loaded model can't record with these language options, as (error code, message), or null. */
  private fun languageProblem(engine: IWhisperEngine, language: String?, candidates: List<String>): Pair<String, String>? {
    engine.languages?.let { available -> // TinyASR: exactly one language per recording
      if (language == "auto" || (language == null && candidates.size > 1)) {
        return E_MODEL to "The loaded model can't detect the language. Set `language` to one of: ${available.joinToString()}"
      }
      val wanted = language ?: candidates.firstOrNull() ?: return null
      return if (engine.supportsLanguage(wanted)) null
        else E_MODEL to "The loaded model doesn't have language '$wanted'. It has: ${available.joinToString()}"
    }
    val unknown = listOfNotNull(language).filterNot { engine.supportsLanguage(it) } +
      candidates.filter { it == "auto" || !engine.supportsLanguage(it) }
    unknown.firstOrNull()?.let {
      return E_RECORDING to "Unknown language '$it'. Use Whisper codes such as \"en\", \"de\" or \"hi\" (\"auto\" only as `language`)"
    }
    return (listOfNotNull(language) + candidates).firstOrNull { it != "en" && it != "auto" && !engine.isMultilingual }?.let {
      E_MODEL to "The loaded model is English-only. Load a multilingual model (\"tiny\", \"base\" or \"small\") to use language '$it'"
    }
  }

  private fun languageOption(o: ReadableMap): String? = o.string("language")?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }

  private fun languagesOption(o: ReadableMap): List<String>? {
    if (!o.hasKey("languages") || o.isNull("languages")) return null
    val array = o.getArray("languages") ?: return null
    return (0 until array.size()).mapNotNull { array.getString(it)?.trim()?.lowercase()?.takeIf { s -> s.isNotEmpty() } }
      .distinct().takeIf { it.isNotEmpty() }
  }

  private fun ReadableMap.number(key: String): Double? = if (hasKey(key) && !isNull(key)) getDouble(key) else null
  private fun ReadableMap.bool(key: String): Boolean? = if (hasKey(key) && !isNull(key)) getBoolean(key) else null
  private fun ReadableMap.string(key: String): String? = if (hasKey(key) && !isNull(key)) getString(key) else null

  private fun emit(event: String, payload: Any) {
    if (!reactApplicationContext.hasActiveReactInstance()) return
    reactApplicationContext
      .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit(event, payload)
  }

  override fun invalidate() {
    transcriber?.let { runCatching { it.stop() } }
    transcriber = null
    if (usingService) RecordingService.stop(reactApplicationContext)
    worker.execute { engine.release() }
    worker.shutdown()
    downloads.shutdown()
    super.invalidate()
  }

  companion object {
    const val NAME = NativeWhisperSttSpec.NAME

    const val EVENT_TRANSCRIPT = "WhisperSttTranscript"
    const val EVENT_ERROR = "WhisperSttError"
    const val EVENT_DOWNLOAD_PROGRESS = "WhisperSttDownloadProgress"
    const val EVENT_RECORDING_STATE = "WhisperSttRecordingState"

    const val E_NOT_INITIALIZED = "E_NOT_INITIALIZED"
    const val E_MODEL = "E_MODEL"
    const val E_DOWNLOAD = "E_DOWNLOAD"
    const val E_CANCELLED = "E_CANCELLED"
    const val E_PERMISSION = "E_PERMISSION"
    const val E_ALREADY_RECORDING = "E_ALREADY_RECORDING"
    const val E_RECORDING = "E_RECORDING"

    private const val PERMISSION_REQUEST_CODE = 4502
  }
}
