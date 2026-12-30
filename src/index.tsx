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
 *
 * The `tinyasr-` models run on TinyASR (Apache-2.0, https://github.com/dkaraush/tinyasr)
 * instead: smaller, faster on the Android phone we compared them on, and more accurate than Whisper `small` in the tested languages except
 * English and Spanish. A recording uses one language, given as `language` (default: the first in
 * `languages`); they can't detect it, and ignore `prompt`.
 *
 * `languages`: the ones tested with this library; null = Whisper's 99. `sizeBytes`: the download.
 * URLs name a fixed revision, so a change upstream can't break the downloads of released versions.
 */
export const MODELS: Record<ModelName, ModelInfo> = {
  'tiny.en': {
    engine: 'whisper',
    languages: ['en'],
    fileName: 'ggml-tiny.en-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en-q8_0.bin',
    sizeBytes: 43_550_795,
    sha256: '5bc2b3860aa151a4c6e7bb095e1fcce7cf12c7b020ca08dcec0c6d018bb7dd94',
  },
  'base.en': {
    engine: 'whisper',
    languages: ['en'],
    fileName: 'ggml-base.en-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en-q8_0.bin',
    sizeBytes: 81_781_811,
    sha256: 'a4d4a0768075e13cfd7e19df3ae2dbc4a68d37d36a7dad45e8410c9a34f8c87e',
  },
  'tiny': {
    engine: 'whisper',
    languages: null,
    fileName: 'ggml-tiny-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny-q8_0.bin',
    sizeBytes: 43_537_433,
    sha256: 'c2085835d3f50733e2ff6e4b41ae8a2b8d8110461e18821b09a15c40c42d1cca',
  },
  'base': {
    engine: 'whisper',
    languages: null,
    fileName: 'ggml-base-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q8_0.bin',
    sizeBytes: 81_768_585,
    sha256: 'c577b9a86e7e048a0b7eada054f4dd79a56bbfa911fbdacf900ac5b567cbb7d9',
  },
  'small': {
    engine: 'whisper',
    languages: null,
    fileName: 'ggml-small-q8_0.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q8_0.bin',
    sizeBytes: 264_464_607,
    sha256: '49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f',
  },
  'tinyasr-en-es': {
    engine: 'tinyasr',
    languages: ['en', 'es'],
    fileName: 'tinyasr-en-es-it-pt.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/en-es-it-pt.tzf.gz',
    sizeBytes: 32_201_841,
    sha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20',
  },
  'tinyasr-fr-de': {
    engine: 'tinyasr',
    languages: ['fr', 'de'],
    fileName: 'tinyasr-fr-de.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/fr-de.tzf.gz',
    sizeBytes: 32_274_593,
    sha256: 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226',
  },
  'tinyasr-ar': {
    engine: 'tinyasr',
    languages: ['ar'],
    fileName: 'tinyasr-ar.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ar.tzf.gz',
    sizeBytes: 31_288_180,
    sha256: 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3',
  },
  'tinyasr-hi-ur': {
    engine: 'tinyasr',
    languages: ['hi', 'ur'],
    fileName: 'tinyasr-hi-mr-ur.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/hi-mr-ur.tzf.gz',
    sizeBytes: 31_845_582,
    sha256: 'e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed',
  },
};

export type ModelName =
  | 'tiny.en'
  | 'base.en'
  | 'tiny'
  | 'base'
  | 'small'
  | 'tinyasr-en-es'
  | 'tinyasr-fr-de'
  | 'tinyasr-ar'
  | 'tinyasr-hi-ur';

export type ModelInfo = {
  engine: 'whisper' | 'tinyasr';
  languages: readonly string[] | null;
  fileName: string;
  url: string;
  sizeBytes: number;
  /** Of the downloaded file, which is checked against it */
  sha256: string;
};

/** Used when no model is named: TinyASR for English (and Spanish, with `language: 'es'`) */
const DEFAULT_MODEL: ModelName = 'tinyasr-en-es';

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
   * (a few dozen words); it's tokenized on every run. Ignored by the `tinyasr-` models.
   */
  prompt?: string;
  /**
   * Spoken language as a Whisper code ("en", "de", "hi", "ja", ...), or "auto" to detect it.
   * Needs a multilingual model ("tiny", "base" or "small") for anything but "en". For
   * Hindi use "tinyasr-hi-ur": "tiny" and "base" write it in Latin or Urdu script instead of
   * Devanagari, and "small" gets most words wrong.
   * Default: "en" with a `.en` model, "auto" with a multilingual one, and the model's first language
   * with a `tinyasr-` model, which can't use "auto".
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
  languages?: readonly string[];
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
  model: ModelName = DEFAULT_MODEL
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
  model: ModelName = DEFAULT_MODEL,
  onProgress?: (event: DownloadProgressEvent) => void
): Promise<string> {
  const { fileName, url, sha256 } = MODELS[model];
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
    return await native().downloadModel(url, fileName, sha256);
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
 * ggml or TinyASR (.tzf) file (e.g. bundled with the app and copied to storage).
 */
export async function init(
  options: { model?: ModelName; modelPath?: string } = {}
): Promise<void> {
  let path = options.modelPath;
  const model = path ? undefined : (options.model ?? DEFAULT_MODEL);
  if (model) {
    path = (await native().getModelPath(MODELS[model].fileName)) ?? undefined;
    if (!path) {
      const error = new Error(
        `Model '${model}' is not downloaded. Call downloadModel('${model}') first.`
      ) as Error & { code: WhisperSttErrorCode };
      error.code = 'E_MODEL';
      throw error;
    }
  }
  await native().loadModel(path!);
  loadedModel = model;
}

/** Registry model loaded by the last init() (undefined for a custom modelPath) */
let loadedModel: ModelName | undefined;
let warnedHindi = false;

/**
 * "tiny" and "base" can't write Hindi: in testing (15 FLEURS clips) base wrote 0% of it in
 * Devanagari, about 100% of characters wrong, and no token filter fixed that; "small" wrote all of
 * it in Devanagari, but with 68% of words wrong on 200 FLEURS clips (tinyasr-hi-ur: 12%). Warn once
 * rather than fail.
 */
function warnIfWeakHindi(options: RecordingOptions) {
  const hindi =
    options.language === 'hi' || (options.languages?.includes('hi') ?? false);
  if (
    warnedHindi ||
    !hindi ||
    (loadedModel !== 'tiny' &&
      loadedModel !== 'base' &&
      loadedModel !== 'small')
  ) {
    return;
  }
  warnedHindi = true;
  console.warn(
    `[react-native-whisper-stt] Hindi with the '${loadedModel}' model is mostly wrong. ` +
      `The 'tinyasr-hi-ur' model is much better, but can't detect the language: use it with ` +
      `language: 'hi'.`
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
  // Codegen's type has a mutable array
  return native().startRecording(
    options as Parameters<Spec['startRecording']>[0]
  );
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
