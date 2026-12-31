import {
  NativeEventEmitter,
  Platform,
  type EmitterSubscription,
} from 'react-native';
import NativeTinyAsrRn, { type Spec } from './NativeTinyAsrRn';

/**
 * TinyASR models (Apache-2.0, https://huggingface.co/TelegramMessenger/TinyASR). A recording uses one
 * model; `languages` are the ones tested with this library, the default one first.
 *
 * `sizeBytes`: the download, which is unpacked on the device. URLs name a fixed revision, so a change
 * upstream can't break the downloads of released versions.
 */
export const MODELS: Record<ModelName, ModelInfo> = {
  'en-es': {
    languages: ['en', 'es'],
    fileName: 'tinyasr-en-es-it-pt.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/en-es-it-pt.tzf.gz',
    sizeBytes: 32_201_841,
    sha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20',
  },
  'fr-de': {
    languages: ['fr', 'de'],
    fileName: 'tinyasr-fr-de.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/fr-de.tzf.gz',
    sizeBytes: 32_274_593,
    sha256: 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226',
  },
  'ar': {
    languages: ['ar'],
    fileName: 'tinyasr-ar.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/ar.tzf.gz',
    sizeBytes: 31_288_180,
    sha256: 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3',
  },
  'hi-ur': {
    languages: ['hi', 'ur'],
    fileName: 'tinyasr-hi-mr-ur.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/hi-mr-ur.tzf.gz',
    sizeBytes: 31_845_582,
    sha256: 'e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed',
  },
};

export type ModelName = 'en-es' | 'fr-de' | 'ar' | 'hi-ur';

export type ModelInfo = {
  languages: readonly string[];
  fileName: string;
  url: string;
  sizeBytes: number;
  /** Of the downloaded file, which is checked against it */
  sha256: string;
};

/** Used when no model is named */
const DEFAULT_MODEL: ModelName = 'en-es';

export type RecordingOptions = {
  /** Silero VAD probability that starts speech. Default 0.45 */
  speechThreshold?: number;
  /** VAD probability below which audio counts as silence. Default 0.3 */
  silenceThreshold?: number;
  /** Pause that ends an utterance. Default 700 */
  endSilenceMs?: number;
  /** Shorter utterances wait to merge with the next one. Default 1000 */
  minUtteranceMs?: number;
  /** Force a cut after this long, at most 29000. Default 20000 */
  maxUtteranceMs?: number;
  /** Audio kept from before speech onset. Default 800 */
  preRollMs?: number;
  /** Emit partial results while someone is speaking. Default true */
  livePartials?: boolean;
  /** Minimum time between partial results. Default 600 */
  partialIntervalMs?: number;
  /**
   * Names and terms you expect, separated by commas, e.g. "Israr Khan, Zerodha, Kubernetes": they are
   * preferred over similar-sounding words. Common words are ignored.
   */
  prompt?: string;
  /**
   * Spoken language: a code of the loaded model ("en", "es", ...; see MODELS), or "auto" to detect it
   * for each utterance. Default: the model's first language, or "auto" when `languages` has several.
   *
   * Each utterance keeps the first language detected with confidence; short utterances that can't be
   * told apart reuse the last confident one. Hindi and Urdu sound alike: set one of them if you can.
   */
  language?: string;
  /** With `language: "auto"`: the languages to choose from. Default: the model's `languages`. */
  languages?: readonly string[];
  /**
   * Testing and benchmarks: stream this 16 kHz mono 16-bit WAV through the pipeline in real time
   * instead of the microphone (no microphone permission needed). Absolute path, file:// URL, or a
   * relative path: under Documents on iOS, under the app's external files dir on Android.
   */
  audioFile?: string;
  /**
   * Android: run a microphone foreground service so transcription continues with the app
   * in the background or the screen off. Default true, or false if the app's manifest leaves the
   * service out (the Expo plugin's `backgroundAudio: false`); asking for it then fails.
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
  /** Code of the language the text was transcribed as (detected with "auto") */
  language: string;
};

export type DownloadProgressEvent = {
  fileName: string;
  bytesWritten: number;
  totalBytes: number;
  /** 0..1, or -1 when the server didn't send a size */
  progress: number;
};

export type TinyAsrErrorCode =
  | 'E_UNSUPPORTED'
  | 'E_NOT_INITIALIZED'
  | 'E_MODEL'
  | 'E_DOWNLOAD'
  | 'E_CANCELLED'
  | 'E_PERMISSION'
  | 'E_ALREADY_RECORDING'
  | 'E_RECORDING';

export type ErrorEvent = { code: TinyAsrErrorCode; message: string };

/**
 * "interrupted": the system took the microphone (a phone call, Siri, an alarm, another app's
 * audio). Recording is paused, not stopped: no transcripts arrive until "resumed", which follows
 * automatically when the system gives the microphone back.
 */
export type RecordingStateEvent = { state: 'interrupted' | 'resumed' };

const EVENTS = {
  transcript: 'TinyAsrRnTranscript',
  error: 'TinyAsrRnError',
  downloadProgress: 'TinyAsrRnDownloadProgress',
  recordingState: 'TinyAsrRnRecordingState',
} as const;

function native(): Spec {
  if (!NativeTinyAsrRn) {
    const error = new Error(
      'tinyasr.rn: native module not found. ' +
        (Platform.OS === 'ios'
          ? 'Run `pod install` in ios/ and rebuild the app.'
          : 'Rebuild the app after installing.') +
        " It needs the New Architecture and doesn't work in Expo Go (use a development build)."
    ) as Error & { code: TinyAsrErrorCode };
    error.code = 'E_UNSUPPORTED';
    throw error;
  }
  return NativeTinyAsrRn;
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
 * unpacked TinyASR (.tzf) file (e.g. bundled with the app and copied to storage).
 */
export async function init(
  options: { model?: ModelName; modelPath?: string } = {}
): Promise<void> {
  loading++;
  try {
    let path = options.modelPath;
    const model = path ? undefined : (options.model ?? DEFAULT_MODEL);
    if (model) {
      path = (await native().getModelPath(MODELS[model].fileName)) ?? undefined;
      if (!path) {
        throw codedError(
          'E_MODEL',
          `Model '${model}' is not downloaded. Call downloadModel('${model}') first.`
        );
      }
    }
    await native().loadModel(path!);
    loadedModel = model;
  } finally {
    loading--;
  }
}

/** init() calls in progress. Native code only knows of one once the file has been found */
let loading = 0;

function codedError(code: TinyAsrErrorCode, message: string) {
  return Object.assign(new Error(message), { code });
}

/** Registry model loaded by the last init() (undefined for a custom modelPath) */
let loadedModel: ModelName | undefined;

export function isInitialized(): boolean {
  return NativeTinyAsrRn?.isInitialized() ?? false;
}

/** Frees the model. Call init() again before recording. */
export function release(): Promise<void> {
  return native().releaseModel();
}

/**
 * Starts continuous transcription from the microphone. Results arrive through
 * addTranscriptListener. Requires microphone permission: see requestMicrophonePermission().
 */
export async function startRecording(
  options: RecordingOptions = {}
): Promise<void> {
  if (loading > 0) {
    throw codedError(
      'E_NOT_INITIALIZED',
      'The model is still loading: wait for init() to finish before startRecording()'
    );
  }
  if (options.language === 'auto' && !options.languages && loadedModel) {
    // The model may know more, but those aren't tested
    options = { ...options, languages: MODELS[loadedModel].languages };
  }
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
  return NativeTinyAsrRn?.isRecording() ?? false;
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
