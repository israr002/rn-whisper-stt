import { TurboModuleRegistry, type TurboModule } from 'react-native';

export interface Spec extends TurboModule {
  /**
   * Downloads `url` into the app's model directory as `fileName` (unpacked if it is gzipped);
   * resolves with the absolute path. `sha256`: expected hash of the downloaded file, or null.
   */
  downloadModel(
    url: string,
    fileName: string,
    sha256: string | null
  ): Promise<string>;
  /** Absolute path of a previously downloaded model, or null. */
  getModelPath(fileName: string): Promise<string | null>;
  deleteModel(fileName: string): Promise<void>;
  /** Cancels a running download of `fileName`; resolves false if it wasn't downloading. */
  cancelDownload(fileName: string): Promise<boolean>;

  // Not init/release: those selectors are reserved by Objective-C memory management
  /** Loads an unpacked TinyASR model (.tzf) from an absolute path and warms it up. */
  loadModel(modelPath: string): Promise<void>;
  isInitialized(): boolean;
  releaseModel(): Promise<void>;

  startRecording(options: {
    speechThreshold?: number;
    silenceThreshold?: number;
    endSilenceMs?: number;
    minUtteranceMs?: number;
    maxUtteranceMs?: number;
    preRollMs?: number;
    livePartials?: boolean;
    partialIntervalMs?: number;
    prompt?: string;
    language?: string;
    languages?: string[];
    audioFile?: string;
    foregroundService?: boolean;
    notificationTitle?: string;
    notificationText?: string;
  }): Promise<void>;
  /** Resolves with the full transcript once the last utterance is transcribed. */
  stopRecording(): Promise<string>;
  isRecording(): boolean;

  /**
   * Transcribes an audio file without playing it. One at a time, and not while recording.
   * Progress arrives as TinyAsrRnFileProgress events.
   */
  transcribeFile(
    path: string,
    options: {
      language?: string;
      languages?: string[];
      prompt?: string;
    }
  ): Promise<{
    text: string;
    segments: {
      text: string;
      startMs: number;
      endMs: number;
      words: { text: string; startMs: number; endMs: number }[];
    }[];
    language: string;
    audioMs: number;
    elapsedMs: number;
  }>;
  /** Cancels the running transcribeFile(); resolves false if none was running. */
  cancelTranscribeFile(): Promise<boolean>;

  /** Asks for microphone access if not decided yet; resolves with whether it's granted. */
  requestMicrophonePermission(): Promise<boolean>;

  // NativeEventEmitter
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.get<Spec>('TinyAsrRn');
