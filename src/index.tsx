import {
  NativeEventEmitter,
  Platform,
  type EmitterSubscription,
} from 'react-native';
import NativeWhisperStt, { type Spec } from './NativeWhisperStt';

/**
 * whisper.cpp ggml models (MIT, https://huggingface.co/ggerganov/whisper.cpp).
 * The `.en` models only know English and are faster and more accurate for it. The others are
 * multilingual (99 languages): pick one of those to use the `language` recording option.
 */
export const MODELS = {
  'tiny.en': {
    fileName: 'ggml-tiny.en-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en-q8_0.bin',
    sizeBytes: 43_550_795,
  },
  'base.en': {
    fileName: 'ggml-base.en-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q8_0.bin',
    sizeBytes: 81_781_811,
  },
  'tiny': {
    fileName: 'ggml-tiny-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny-q8_0.bin',
    sizeBytes: 43_537_433,
  },
  'base': {
    fileName: 'ggml-base-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin',
    sizeBytes: 81_768_585,
  },
  'small': {
    fileName: 'ggml-small-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q8_0.bin',
    sizeBytes: 264_464_607,
  },
} as const;

export type ModelName = keyof typeof MODELS;

export type RecordingOptions = {
  /** Silero VAD probability that starts speech. Default 0.45 */
  speechThreshold?: number;
  /** VAD probability below which audio counts as silence. Default 0.3 */
  silenceThreshold?: number;
  /** Pause that ends an utterance. Default 700 */
  endSilenceMs?: number;
  /** Shorter utterances wait to merge with the next one. Default 1000 */
  minUtteranceMs?: number;
  /** Force a cut after this long (Whisper's window is 30s). Default 20000 */
  maxUtteranceMs?: number;
  /** Audio kept from before speech onset. Default 800 */
  preRollMs?: number;
  /** Emit partial results while someone is speaking. Default true */
  livePartials?: boolean;
  /** Minimum time between partial results. Default 600 */
  partialIntervalMs?: number;
  /**
   * Vocabulary hint: names, companies and terms you expect, e.g. "Israr Khan, Zerodha, Kubernetes".
   * Whisper treats it as preceding text, so it nudges spelling towards these words. Keep it short
   * (a few dozen words); it's tokenized on every run.
   */
  prompt?: string;
  /**
   * Spoken language as a Whisper code ("en", "de", "hi", "ja", ...), or "auto" to detect it.
   * Needs a multilingual model ("tiny", "base" or "small") for anything but "en". Hindi needs
   * "small": "tiny" and "base" write it in Latin or Urdu script instead of Devanagari.
   * Default: "en" with a `.en` model, "auto" with a multilingual one.
   *
   * Detection runs once per utterance (a separate encoder pass, so "auto" costs a little more
   * than a fixed language). Each utterance keeps the first language detected with confidence;
   * short utterances that can't be told apart reuse the last confident language.
   */
  language?: string;
  /**
   * With `language: "auto"`: the languages to choose from, e.g. ["en", "de"]. Strongly
   * recommended when you know them: across all 99 languages, detection on a second or two of
   * speech often picks a wrong but similar-sounding one. A single entry fixes the language.
   */
  languages?: string[];
  /**
   * Testing and benchmarks: stream this 16 kHz mono 16-bit WAV through the pipeline in real time
   * instead of the microphone (no microphone permission needed). Absolute path, file:// URL, or a
   * relative path: under Documents on iOS, under the app's external files dir on Android.
   */
  audioFile?: string;
  /**
   * Android: run a microphone foreground service so transcription continues with the app
   * in the background or the screen off. Default true
   */
  foregroundService?: boolean;
  /** Android foreground-service notification text. */
  notificationTitle?: string;
  notificationText?: string;
};

export type TranscriptEvent = {
  /** Utterance id within the current recording; a partial is replaced by the final with the same id */
  id: number;
  text: string;
  isFinal: boolean;
  /** Length of the audio that was transcribed */
  audioMs: number;
  /** Time from the end of the utterance (or partial snapshot) to the result */
  latencyMs: number;
  /** Whisper code of the language the text was transcribed as (detected with "auto") */
  language: string;
};

export type DownloadProgressEvent = {
  fileName: string;
  bytesWritten: number;
  totalBytes: number;
  /** 0..1, or -1 when the server didn't send a size */
  progress: number;
};

export type WhisperSttErrorCode =
  | 'E_UNSUPPORTED'
  | 'E_NOT_INITIALIZED'
  | 'E_MODEL'
  | 'E_DOWNLOAD'
  | 'E_CANCELLED'
  | 'E_PERMISSION'
  | 'E_ALREADY_RECORDING'
  | 'E_RECORDING';

export type ErrorEvent = { code: WhisperSttErrorCode; message: string };

/**
 * "interrupted": the system took the microphone (a phone call, Siri, an alarm, another app's
 * audio). Recording is paused, not stopped: no transcripts arrive until "resumed", which follows
 * automatically when the system gives the microphone back.
 */
export type RecordingStateEvent = { state: 'interrupted' | 'resumed' };

const EVENTS = {
  transcript: 'WhisperSttTranscript',
  error: 'WhisperSttError',
  downloadProgress: 'WhisperSttDownloadProgress',
  recordingState: 'WhisperSttRecordingState',
} as const;

function native(): Spec {
  if (!NativeWhisperStt) {
    const error = new Error(
      'react-native-whisper-stt: native module not found. ' +
        (Platform.OS === 'ios'
          ? 'Run `pod install` in ios/ and rebuild the app.'
          : 'Rebuild the app after installing.') +
        " It needs the New Architecture and doesn't work in Expo Go (use a development build)."
    ) as Error & { code: WhisperSttErrorCode };
    error.code = 'E_UNSUPPORTED';
    throw error;
  }
  return NativeWhisperStt;
}

let emitter: NativeEventEmitter | undefined;
function events(): NativeEventEmitter {
  emitter ??= new NativeEventEmitter(native());
  return emitter;
}

/** Path of a downloaded model, or null if it hasn't been downloaded yet. */
export function getModelPath(
  model: ModelName = 'tiny.en'
): Promise<string | null> {
  return native().getModelPath(MODELS[model].fileName);
}

/**
 * Downloads a model once and caches it in app storage (no-op if already present).
 * Resolves with the model's absolute path.
 *
 * If the connection drops, it retries and continues from the bytes already downloaded; it gives
 * up after about 30 s without progress (E_DOWNLOAD). The partial file is kept, so calling it
 * again continues where it stopped. Calling it again while it's running joins that download.
 */
export async function downloadModel(
  model: ModelName = 'tiny.en',
  onProgress?: (event: DownloadProgressEvent) => void
): Promise<string> {
  const { fileName, url } = MODELS[model];
  const existing = await native().getModelPath(fileName);
  if (existing) return existing;

  const sub = onProgress
    ? events().addListener(
        EVENTS.downloadProgress,
        (e: DownloadProgressEvent) => {
          if (e.fileName === fileName) onProgress(e);
        }
      )
    : undefined;
  try {
    return await native().downloadModel(url, fileName);
  } finally {
    sub?.remove();
  }
}

/** Deletes a downloaded model, and cancels and discards a download of it in progress. */
export function deleteModel(model: ModelName): Promise<void> {
  return native().deleteModel(MODELS[model].fileName);
}

/**
 * Cancels a running `downloadModel()` of this model: that promise rejects with `E_CANCELLED`, and
 * the partial download is discarded. Resolves with whether a download was running.
 */
export function cancelDownload(model: ModelName): Promise<boolean> {
  return native().cancelDownload(MODELS[model].fileName);
}

/**
 * Loads a model. Pass `model` to use a downloaded registry model, or `modelPath` for your own
 * ggml file (e.g. bundled with the app and copied to storage).
 */
export async function init(
  options: { model?: ModelName; modelPath?: string } = {}
): Promise<void> {
  let path = options.modelPath;
  loadedModel = undefined;
  if (!path) {
    const model = options.model ?? 'tiny.en';
    loadedModel = model;
    path = (await native().getModelPath(MODELS[model].fileName)) ?? undefined;
    if (!path) {
      const error = new Error(
        `Model '${model}' is not downloaded. Call downloadModel('${model}') first.`
      ) as Error & { code: WhisperSttErrorCode };
      error.code = 'E_MODEL';
      throw error;
    }
  }
  return native().loadModel(path);
}

/** Registry model passed to the last init() (undefined for a custom modelPath) */
let loadedModel: ModelName | undefined;
let warnedHindi = false;

/**
 * "tiny" and "base" can't write Hindi: in testing (15 FLEURS clips) base wrote 0% of it in
 * Devanagari, about 100% of characters wrong, and no token filter fixed that; "small" wrote all of
 * it in Devanagari with ~27% of characters wrong. Warn once rather than fail.
 */
function warnIfWeakHindi(options: RecordingOptions) {
  const hindi =
    options.language === 'hi' || (options.languages?.includes('hi') ?? false);
  if (
    warnedHindi ||
    !hindi ||
    (loadedModel !== 'tiny' && loadedModel !== 'base')
  ) {
    return;
  }
  warnedHindi = true;
  console.warn(
    `[react-native-whisper-stt] Hindi with the '${loadedModel}' model comes out in Latin or ` +
      `Urdu script and is mostly wrong. Use the 'small' model for Hindi.`
  );
}

export function isInitialized(): boolean {
  return NativeWhisperStt?.isInitialized() ?? false;
}

/** Frees the model. Call init() again before recording. */
export function release(): Promise<void> {
  return native().releaseModel();
}

/**
 * Starts continuous transcription from the microphone. Results arrive through
 * addTranscriptListener. Requires microphone permission: see requestMicrophonePermission().
 */
export function startRecording(options: RecordingOptions = {}): Promise<void> {
  warnIfWeakHindi(options);
  return native().startRecording(options);
}

/** Stops recording; resolves with the full transcript once the last utterance is done. */
export function stopRecording(): Promise<string> {
  return native().stopRecording();
}

/**
 * Asks for microphone access if it hasn't been decided yet; resolves with whether it's granted.
 * Android 13+ apps should also request POST_NOTIFICATIONS so the recording notification shows.
 */
export function requestMicrophonePermission(): Promise<boolean> {
  return native().requestMicrophonePermission();
}

export function isRecording(): boolean {
  return NativeWhisperStt?.isRecording() ?? false;
}

export function addTranscriptListener(
  listener: (event: TranscriptEvent) => void
): EmitterSubscription {
  return events().addListener(EVENTS.transcript, listener);
}

export function addErrorListener(
  listener: (event: ErrorEvent) => void
): EmitterSubscription {
  return events().addListener(EVENTS.error, listener);
}

/** Called when the system interrupts recording and when recording resumes. See RecordingStateEvent. */
export function addRecordingStateListener(
  listener: (event: RecordingStateEvent) => void
): EmitterSubscription {
  return events().addListener(EVENTS.recordingState, listener);
}
