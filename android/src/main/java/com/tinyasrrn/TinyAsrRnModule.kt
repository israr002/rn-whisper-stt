package com.tinyasrrn

import android.Manifest
import android.app.ActivityManager
import android.content.ComponentName
import android.content.pm.PackageManager
import android.util.Log
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.core.PermissionAwareActivity
import com.tinyasrrn.recorder.RecordingService
import com.tinyasrrn.recorder.StreamingTranscriber
import com.tinyasrrn.engine.FileSegment
import com.tinyasrrn.engine.FileWord
import com.tinyasrrn.engine.TinyAsrEngine
import com.tinyasrrn.file.FileCancelledException
import com.tinyasrrn.file.FileInputException
import com.tinyasrrn.file.FileTranscriber
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

private const val LOG_TAG = "TinyAsrRn"

class TinyAsrRnModule(reactContext: ReactApplicationContext) :
  NativeTinyAsrRnSpec(reactContext) {

  private val engine = TinyAsrEngine(reactContext)
  // Loads and releases not finished yet. Recording can't start meanwhile: its model is about to be freed
  private val engineChanges = AtomicInteger(0)
  private val models = ModelDownloader(reactContext)

  // Single thread: model init, then every transcription job, strictly in order
  private val worker = Executors.newSingleThreadExecutor { Thread(it, "TinyAsrWorker") }
  // Separate so a download never delays transcription
  private val downloads = Executors.newSingleThreadExecutor { Thread(it, "TinyAsrDownload") }

  @Volatile private var transcriber: StreamingTranscriber? = null
  // The last stopRecording(), while it still transcribes the end of the recording
  @Volatile private var stopping: Thread? = null
  private var usingService = false
  // transcribeFile() in progress. It has the worker and the model to itself
  @Volatile private var fileJob: FileTranscriber? = null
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
    if (fileJob != null) return promise.reject(E_BUSY, "$FILE_RUNNING before loading a model")
    changeEngine(promise) {
      if (engine.initialize(modelPath)) { // frees the current model first, so two are never in memory
        null
      } else {
        "Failed to load model at $modelPath" + (engine.loadError?.let { ": $it" } ?: "")
      }
    }
  }

  override fun isInitialized(): Boolean = engine.isInitialized

  override fun releaseModel(promise: Promise) {
    if (transcriber != null) return promise.reject(E_ALREADY_RECORDING, "Stop recording before releasing the model")
    if (fileJob != null) return promise.reject(E_BUSY, "$FILE_RUNNING before releasing the model")
    changeEngine(promise) {
      engine.release()
      null
    }
  }

  /**
   * Runs [change] on the worker, after a stopRecording() that is still finishing. [change] returns
   * what went wrong, or null.
   */
  private fun changeEngine(promise: Promise, change: () -> String?) {
    engineChanges.incrementAndGet()
    val job = Runnable {
      val outcome = runCatching(change)
      // Before the promise settles: the app may start recording the moment init() resolves
      engineChanges.decrementAndGet()
      outcome.fold(
        { problem -> if (problem == null) promise.resolve(null) else promise.reject(E_MODEL, problem) },
        { e ->
          Log.e(LOG_TAG, "Changing the model failed", e)
          promise.reject(E_MODEL, e.message ?: "Failed to change the model", e)
        },
      )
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
    if (!engine.isInitialized) return promise.reject(E_NOT_INITIALIZED, "Call init() before startRecording()")
    if (transcriber != null) return promise.reject(E_ALREADY_RECORDING, "Already recording")
    if (fileJob != null) return promise.reject(E_BUSY, "$FILE_RUNNING before recording")
    val audioFile = options.string("audioFile")?.takeIf { it.isNotBlank() }
    if (audioFile == null && ContextCompat.checkSelfPermission(reactApplicationContext, Manifest.permission.RECORD_AUDIO)
      != PackageManager.PERMISSION_GRANTED
    ) {
      return promise.reject(E_PERMISSION, "RECORD_AUDIO permission not granted")
    }

    // `language` may be "auto"; `languages` (the candidates for detection) must be real codes
    val language = languageOption(options)
    val candidates = languagesOption(options).orEmpty()
    languageProblem(listOfNotNull(language?.takeIf { it != "auto" }) + candidates)?.let { return promise.reject(E_MODEL, it) }

    // An app can leave the service out of its manifest (the Expo plugin's backgroundAudio: false)
    val wantsService = options.bool("foregroundService")
    val hasService = hasRecordingService()
    if (wantsService == true && !hasService) {
      return promise.reject(
        E_RECORDING,
        "foregroundService: true needs the recording service, which this app's manifest removes " +
          "(backgroundAudio: false in the Expo plugin)",
      )
    }

    // Android 14+ refuses a microphone foreground service without RECORD_AUDIO (only possible here
    // with audioFile) or while the app is in the background; the refusal is thrown inside the
    // service on the main thread, so it must be avoided up front rather than caught here.
    usingService = (wantsService ?: true) && hasService && hasMicPermission()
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

  // --- Files ----------------------------------------------------------------------------------

  override fun transcribeFile(path: String, options: ReadableMap, promise: Promise) {
    if (engineChanges.get() > 0) {
      return promise.reject(E_NOT_INITIALIZED, "The model is still loading: wait for init() to finish before transcribeFile()")
    }
    if (!engine.isInitialized) return promise.reject(E_NOT_INITIALIZED, "Call init() before transcribeFile()")
    if (transcriber != null) return promise.reject(E_ALREADY_RECORDING, "Stop recording before transcribing a file")
    if (fileJob != null) return promise.reject(E_BUSY, "Another file is being transcribed")
    val language = languageOption(options)
    val candidates = languagesOption(options)
    languageProblem(listOfNotNull(language?.takeIf { it != "auto" }) + candidates.orEmpty())?.let { return promise.reject(E_MODEL, it) }

    val job = FileTranscriber(
      reactApplicationContext, engine, path,
      language?.let { engine.modelCode(it) }, candidates?.map { engine.modelCode(it) },
      options.string("prompt")?.takeIf { it.isNotBlank() }, fileListener,
    )
    fileJob = job
    val work = Runnable {
      val outcome = runCatching { job.run() }
      fileJob = null // before the promise settles: the app may start the next thing at once
      outcome.fold(
        { result ->
          promise.resolve(Arguments.createMap().apply {
            putString("text", result.text)
            putArray("segments", Arguments.createArray().apply { result.segments.forEach { pushMap(segmentMap(it)) } })
            putString("language", result.language)
            putDouble("audioMs", result.audioMs.toDouble())
            putDouble("elapsedMs", result.elapsedMs.toDouble())
          })
        },
        { e ->
          when (e) {
            is FileCancelledException -> promise.reject(E_CANCELLED, "File transcription cancelled", e)
            is FileInputException -> promise.reject(E_FILE, e.message ?: "Could not read the file", e)
            else -> {
              Log.e(LOG_TAG, "File transcription failed", e)
              promise.reject(E_MODEL, e.message ?: "File transcription failed", e)
            }
          }
        },
      )
    }
    // After a stopRecording() that is still finishing, as changeEngine() does
    val finishing = stopping?.takeIf { it.isAlive }
    val queued = runCatching {
      if (finishing == null) {
        worker.execute(work)
      } else {
        Thread {
          finishing.join()
          runCatching { worker.execute(work) }.onFailure { // the module may be gone by now
            fileJob = null
            promise.reject(E_MODEL, "The module is shutting down")
          }
        }.start()
      }
    }
    if (queued.isFailure) {
      fileJob = null
      promise.reject(E_MODEL, "The module is shutting down")
    }
  }

  // Not on the worker: the file it cancels is running there
  override fun cancelTranscribeFile(promise: Promise) {
    val job = fileJob
    job?.cancel()
    promise.resolve(job != null)
  }

  private val fileListener = object : FileTranscriber.Listener {
    override fun onProgress(progress: Double, positionMs: Long, segment: FileSegment?) {
      emit(EVENT_FILE_PROGRESS, Arguments.createMap().apply {
        putDouble("progress", progress)
        putDouble("positionMs", positionMs.toDouble())
        if (segment != null) putMap("segment", segmentMap(segment))
      })
    }
  }

  private fun segmentMap(segment: FileSegment) = Arguments.createMap().apply {
    putString("text", segment.text)
    putDouble("startMs", segment.startMs.toDouble())
    putDouble("endMs", segment.endMs.toDouble())
    putArray("words", wordArray(segment.words))
  }

  private fun wordArray(words: List<FileWord>) = Arguments.createArray().apply {
    words.forEach { word ->
      pushMap(Arguments.createMap().apply {
        putString("text", word.text)
        putDouble("startMs", word.startMs.toDouble())
        putDouble("endMs", word.endMs.toDouble())
      })
    }
  }

  // Required by NativeEventEmitter
  override fun addListener(eventName: String) {}
  override fun removeListeners(count: Double) {}

  private val listener = object : StreamingTranscriber.Listener {
    override fun onTranscript(
      segmentId: Int, text: String, words: List<FileWord>, isFinal: Boolean, audioMs: Int, latencyMs: Long, language: String,
    ) {
      if (isFinal) synchronized(finalSegments) { finalSegments[segmentId] = text }
      emit(EVENT_TRANSCRIPT, Arguments.createMap().apply {
        putInt("id", segmentId)
        putString("text", text)
        putBoolean("isFinal", isFinal)
        putInt("audioMs", audioMs)
        putDouble("latencyMs", latencyMs.toDouble())
        putString("language", language)
        putArray("words", wordArray(words))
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
      language = languageOption(o)?.let { engine.modelCode(it) },
      languages = languagesOption(o)?.map { engine.modelCode(it) },
      audioFile = o.string("audioFile")?.takeIf { it.isNotBlank() },
    )
  }

  private fun hasMicPermission() =
    ContextCompat.checkSelfPermission(reactApplicationContext, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED

  private fun hasRecordingService() = try {
    reactApplicationContext.packageManager.getServiceInfo(
      ComponentName(reactApplicationContext, RecordingService::class.java), 0
    )
    true
  } catch (e: PackageManager.NameNotFoundException) {
    false
  }

  /** A visible activity: what Android requires to start a microphone foreground service. */
  private fun isAppInForeground(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
  }

  /** Why the loaded model can't record in these languages, or null. */
  private fun languageProblem(wanted: List<String>): String? {
    val missing = wanted.firstOrNull { !engine.supportsLanguage(it) } ?: return null
    return "The loaded model doesn't have language '$missing'. It has: ${engine.languages.joinToString()}"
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
    fileJob?.cancel()
    worker.execute { engine.release() }
    worker.shutdown()
    downloads.shutdown()
    super.invalidate()
  }

  companion object {
    const val NAME = NativeTinyAsrRnSpec.NAME

    const val EVENT_TRANSCRIPT = "TinyAsrRnTranscript"
    const val EVENT_ERROR = "TinyAsrRnError"
    const val EVENT_DOWNLOAD_PROGRESS = "TinyAsrRnDownloadProgress"
    const val EVENT_RECORDING_STATE = "TinyAsrRnRecordingState"
    const val EVENT_FILE_PROGRESS = "TinyAsrRnFileProgress"

    const val E_NOT_INITIALIZED = "E_NOT_INITIALIZED"
    const val E_MODEL = "E_MODEL"
    const val E_DOWNLOAD = "E_DOWNLOAD"
    const val E_CANCELLED = "E_CANCELLED"
    const val E_PERMISSION = "E_PERMISSION"
    const val E_ALREADY_RECORDING = "E_ALREADY_RECORDING"
    const val E_RECORDING = "E_RECORDING"
    const val E_FILE = "E_FILE"
    const val E_BUSY = "E_BUSY"

    private const val FILE_RUNNING = "A file is being transcribed: wait for it, or call cancelTranscribeFile(),"

    private const val PERMISSION_REQUEST_CODE = 4502
  }
}
