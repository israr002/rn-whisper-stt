import { useEffect, useState } from 'react';
import {
  Platform,
  SafeAreaView,
  Settings,
  StyleSheet,
  Text,
} from 'react-native';
import {
  addErrorListener,
  addRecordingStateListener,
  addTranscriptListener,
  cancelTranscribeFile,
  downloadModel,
  init,
  release,
  requestMicrophonePermission,
  startRecording,
  stopRecording,
  transcribeFile,
  type ModelName,
} from 'tinyasr.rn';

export type BenchParams = {
  file?: string;
  seconds?: number;
  /** A registry name, or the absolute path of a model file */
  model?: string;
  /** Comma-separated candidate languages, e.g. "en,es": detects which is spoken */
  languages?: string;
  /** One fixed language, e.g. "hi"; default: the model's first */
  language?: string;
  /** Names and terms to prefer */
  prompt?: string;
  /** "1": run with the microphone foreground service, as a real background session does */
  fgs?: string;
  /** "1": transcribeFile() (any audio format, as fast as the phone can) instead of real time */
  fast?: string;
  /** With fast: call cancelTranscribeFile() after this many ms */
  cancelMs?: number;
  /** Download and load the model of this language (init({ language })) instead of `model` */
  initLanguage?: string;
  /** The same for several, comma-separated: init({ languages }) */
  initLanguages?: string;
  /**
   * "rules": what transcribeFile() refuses, and what is refused while it runs.
   * "hooks": the hooks screen (src/HooksDemo.tsx) records the file by itself
   */
  scenario?: string;
};

/** The error code a call rejects with, or what it resolved with */
async function outcome(call: () => Promise<unknown>) {
  try {
    const value = await call();
    return typeof value === 'object' ? 'ok' : `ok: ${value}`;
  } catch (e: any) {
    return `${e?.code}: ${e?.message}`;
  }
}

/** Needs nothere.wav missing, and bad.m4a, long30.m4a, session.wav and s44.wav in the files dir */
async function rules() {
  const missing = await outcome(() => transcribeFile('nothere.wav'));
  const notAudio = await outcome(() => transcribeFile('bad.m4a'));

  const first = outcome(() => transcribeFile('long30.m4a'));
  await new Promise<void>((r) => setTimeout(r, 1500));
  const secondFile = await outcome(() => transcribeFile('s44.wav'));
  const recordDuringFile = await outcome(() =>
    startRecording({ audioFile: 'session.wav', foregroundService: false })
  );
  const initDuringFile = await outcome(() => init());
  const releaseDuringFile = await outcome(() => release());
  const cancel = await outcome(cancelTranscribeFile);
  const cancelled = await first;
  const cancelAgain = await outcome(cancelTranscribeFile);

  await startRecording({ audioFile: 'session.wav', foregroundService: false });
  const fileDuringRecording = await outcome(() => transcribeFile('s44.wav'));
  await stopRecording();

  const after = await transcribeFile('s44.wav');
  return {
    missing,
    notAudio,
    secondFile,
    recordDuringFile,
    initDuringFile,
    releaseDuringFile,
    cancel,
    cancelled,
    cancelAgain,
    fileDuringRecording,
    after: after.text,
  };
}

/** iOS: NSUserDefaults `benchResult`. Android: logcat lines "BENCH_RESULT <i>/<n> <chunk>" */
export function report(result: object) {
  const json = JSON.stringify(result);
  if (Platform.OS === 'ios') {
    Settings.set({ benchResult: json });
    return;
  }
  const size = 2000;
  const n = Math.ceil(json.length / size);
  for (let i = 0; i < n; i++) {
    console.log(
      `BENCH_RESULT ${i + 1}/${n} ${json.slice(i * size, (i + 1) * size)}`
    );
  }
}

/**
 * Benchmark: streams a 16 kHz mono WAV through the live pipeline in real time and records when
 * each result arrives. The file is relative to Documents (iOS) or the app's external files dir
 * (Android). Started from index.js: iOS launch arguments
 * `-bench 1 -benchFile session.wav -benchSeconds 192 [-benchModel fr-de] [-benchLanguages fr,de]`,
 * or on Android the deep link tinyasrbench://run?file=session.wav&seconds=192[&model=fr-de&languages=fr,de]
 *
 * With `-benchFast 1` / `&fast=1` the file (WAV, M4A, MP3, ...) goes through transcribeFile()
 * instead, and `-benchCancelMs 3000` / `&cancelMs=3000` cancels it after that long.
 */
export default function Bench(params: BenchParams) {
  const [status, setStatus] = useState('Starting benchmark…');

  useEffect(() => {
    (async () => {
      const file = params.file || 'session.wav';
      const seconds = params.seconds || 60;
      const model = (params.model || 'en-es') as ModelName;
      const languages = params.languages
        ? params.languages.split(',').filter(Boolean)
        : undefined;
      try {
        const isPath = model.startsWith('/');
        const initLanguages = params.initLanguages?.split(',').filter(Boolean);
        if (initLanguages) {
          setStatus(`Downloading the model for ${initLanguages.join(', ')}…`);
          await downloadModel({ languages: initLanguages });
        } else if (params.initLanguage) {
          setStatus(`Downloading the model for ${params.initLanguage}…`);
          await downloadModel({ language: params.initLanguage });
        } else if (!isPath) {
          setStatus(`Downloading ${model}…`);
          await downloadModel(model);
        }
        const loadStart = Date.now();
        if (initLanguages) {
          await init({ languages: initLanguages });
        } else if (params.initLanguage) {
          await init({ language: params.initLanguage });
        } else {
          await init(isPath ? { modelPath: model } : { model });
        }
        const loadMs = Date.now() - loadStart;

        if (params.scenario === 'rules') {
          setStatus('Checking the rules…');
          report({ lib: 'tinyasr.rn', model, rules: await rules() });
          setStatus('Done');
          return;
        }

        if (params.fast === '1') {
          let progressEvents = 0;
          setStatus(`Transcribing ${file}…`);
          if (params.cancelMs)
            setTimeout(cancelTranscribeFile, params.cancelMs);
          const result = await transcribeFile(
            file,
            {
              ...(languages ? { language: 'auto', languages } : {}),
              ...(params.language ? { language: params.language } : {}),
              prompt: params.prompt,
            },
            (e) => {
              progressEvents += 1;
              setStatus(`${file}: ${Math.round(e.progress * 100)}%`);
            }
          );
          report({
            lib: 'tinyasr.rn',
            model,
            loadMs,
            progressEvents,
            ...result,
          });
          setStatus(
            `Done: ${result.segments.length} segments, ${result.audioMs} ms of audio in ${result.elapsedMs} ms`
          );
          return;
        }

        const finals: object[] = [];
        let partials = 0;
        let partialsWithWords = 0;
        let t0 = 0;
        const sub = addTranscriptListener((e) => {
          const t = Date.now() - t0;
          if (!e.isFinal) {
            partials += 1;
            if (e.words?.length) partialsWithWords += 1;
            return;
          }
          if (e.text) {
            finals.push({
              t,
              text: e.text,
              audioMs: e.audioMs,
              latencyMs: e.latencyMs,
              language: e.language,
              words: e.words,
            });
          }
        });
        if (file === 'mic' && !(await requestMicrophonePermission())) {
          throw new Error('Microphone permission denied');
        }
        // Interruptions and errors during the run, with the time since start
        const events: { t: number; event: string }[] = [];
        const stateSub = addRecordingStateListener((e) =>
          events.push({ t: Date.now() - t0, event: e.state })
        );
        const errorSub = addErrorListener((e) =>
          events.push({ t: Date.now() - t0, event: `error: ${e.message}` })
        );
        setStatus(`Streaming ${file} for ${seconds}s…`);
        t0 = Date.now();
        await startRecording({
          // file=mic: the real microphone (background tests) instead of a WAV
          ...(file === 'mic' ? {} : { audioFile: file }),
          foregroundService: params.fgs === '1',
          ...(languages ? { language: 'auto', languages } : {}),
          ...(params.language ? { language: params.language } : {}),
          prompt: params.prompt,
        });
        await new Promise<void>((r) => setTimeout(r, seconds * 1000));
        const stopStart = Date.now();
        await stopRecording();
        const stopMs = Date.now() - stopStart;
        sub.remove();
        stateSub.remove();
        errorSub.remove();

        const result = {
          lib: 'tinyasr.rn',
          model,
          languages,
          loadMs,
          stopMs,
          partials,
          partialsWithWords,
          events,
          finals,
        };
        report(result);
        setStatus(`Done: ${finals.length} finals, ${partials} partials`);
      } catch (e: any) {
        report({ error: String(e?.message ?? e) });
        setStatus(`Failed: ${e?.message ?? e}`);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <SafeAreaView style={styles.center}>
      <Text>{status}</Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
});
