import { useCallback, useEffect, useRef, useState } from 'react';
import {
  addErrorListener,
  addRecordingStateListener,
  addTranscriptListener,
  downloadModel,
  init,
  requestMicrophonePermission,
  startRecording,
  stopRecording,
  type ModelName,
  type RecordingOptions,
  type TranscriptEvent,
} from './index';

type ModelChoice =
  ModelName | { language?: string; languages?: readonly string[] };

export type ModelState = {
  /** The model is downloaded and loaded: recordings and files can start */
  ready: boolean;
  /** 0..1 of the download, or -1 when the server didn't send a size. 1 once it is on the device */
  progress: number;
  /** Why it isn't ready, with `code` as for the functions (E_DOWNLOAD, E_MODEL, ...) */
  error?: Error;
};

/**
 * Downloads the model (once; later it is read from the device) and loads it:
 *
 *     const model = useModel({ language: 'en' });
 *     if (!model.ready) return <Text>{Math.round(model.progress * 100)}%</Text>;
 *
 * Takes what downloadModel() takes: a language, several languages, or a model's name. The model
 * stays loaded when the component goes away; call release() to free it.
 */
export function useModel(choice: ModelChoice = {}): ModelState {
  const [state, setState] = useState<ModelState>({
    ready: false,
    progress: 0,
  });
  // A new object with the same contents isn't a new choice
  const key = JSON.stringify(choice);

  useEffect(() => {
    let current = true;
    const wanted: ModelChoice = JSON.parse(key);
    setState({ ready: false, progress: 0 });
    (async () => {
      try {
        await downloadModel(wanted, (event) => {
          if (current) setState({ ready: false, progress: event.progress });
        });
        await init(typeof wanted === 'string' ? { model: wanted } : wanted);
        if (current) setState({ ready: true, progress: 1 });
      } catch (error) {
        if (current) {
          setState((s) => ({ ...s, ready: false, error: error as Error }));
        }
      }
    })();
    return () => {
      current = false;
    };
  }, [key]);

  return state;
}

export type Transcription = {
  /** The finished sentences so far, joined with spaces */
  text: string;
  /** What is being said now. It can still change, and is empty between sentences */
  partial: string;
  /** The final event of each sentence, with its words and their times, language and latency */
  finals: TranscriptEvent[];
  isRecording: boolean;
  /** The system has taken the microphone (a phone call, Siri, an alarm); it resumes by itself */
  interrupted: boolean;
  /** The last thing that went wrong, with `code` (E_PERMISSION, E_RECORDING, ...) */
  error?: Error;
  /** Asks for the microphone if needed and starts a new recording, clearing the text */
  start: (options?: RecordingOptions) => Promise<void>;
  /** Stops and resolves with the whole transcript */
  stop: () => Promise<string>;
  /** Clears the text */
  reset: () => void;
};

/**
 * Live transcription in a component. Load a model first (useModel(), or init()):
 *
 *     const { text, partial, isRecording, start, stop } = useTranscription();
 *
 * `options` are those of startRecording(), for every recording this component starts. The
 * recording stops when the component goes away.
 */
export function useTranscription(options?: RecordingOptions): Transcription {
  const [finals, setFinals] = useState<TranscriptEvent[]>([]);
  const [partial, setPartial] = useState('');
  const [isRecording, setRecording] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [error, setError] = useState<Error | undefined>();
  // Whether this component has a recording running, for the listeners and for leaving
  const mine = useRef(false);
  const defaults = useRef(options);
  defaults.current = options;

  useEffect(() => {
    const subscriptions = [
      addTranscriptListener((event) => {
        if (!mine.current) return;
        if (!event.isFinal) {
          setPartial(event.text);
          return;
        }
        setPartial('');
        // An empty final takes back a partial that turned out not to be speech
        if (event.text) setFinals((list) => [...list, event]);
      }),
      addErrorListener((event) => {
        if (!mine.current) return;
        setError(Object.assign(new Error(event.message), { code: event.code }));
      }),
      addRecordingStateListener((event) => {
        if (mine.current) setInterrupted(event.state === 'interrupted');
      }),
    ];
    return () => {
      subscriptions.forEach((subscription) => subscription.remove());
      if (mine.current) {
        mine.current = false;
        stopRecording().catch(() => {});
      }
    };
  }, []);

  const reset = useCallback(() => {
    setFinals([]);
    setPartial('');
    setError(undefined);
  }, []);

  const start = useCallback(
    async (overrides?: RecordingOptions) => {
      reset();
      try {
        if (!(await requestMicrophonePermission())) {
          throw Object.assign(new Error('Microphone permission denied'), {
            code: 'E_PERMISSION',
          });
        }
        // Before it starts: the first events can arrive before the promise resolves
        mine.current = true;
        await startRecording({ ...defaults.current, ...overrides });
        setInterrupted(false);
        setRecording(true);
      } catch (e) {
        mine.current = false;
        setError(e as Error);
        throw e;
      }
    },
    [reset]
  );

  const stop = useCallback(async () => {
    try {
      // Its last events arrive before it resolves
      return await stopRecording();
    } catch (e) {
      setError(e as Error);
      throw e;
    } finally {
      mine.current = false;
      setRecording(false);
      setInterrupted(false);
      setPartial('');
    }
  }, []);

  return {
    text: finals.map((event) => event.text).join(' '),
    partial,
    finals,
    isRecording,
    interrupted,
    error,
    start,
    stop,
    reset,
  };
}
