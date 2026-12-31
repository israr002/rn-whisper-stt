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
  downloadModel,
  init,
  requestMicrophonePermission,
  startRecording,
  stopRecording,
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
};

/** iOS: NSUserDefaults `benchResult`. Android: logcat lines "BENCH_RESULT <i>/<n> <chunk>" */
function report(result: object) {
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
        if (!isPath) {
          setStatus(`Downloading ${model}…`);
          await downloadModel(model);
        }
        const loadStart = Date.now();
        await init(isPath ? { modelPath: model } : { model });
        const loadMs = Date.now() - loadStart;

        const finals: object[] = [];
        let partials = 0;
        let t0 = 0;
        const sub = addTranscriptListener((e) => {
          const t = Date.now() - t0;
          if (!e.isFinal) {
            partials += 1;
            return;
          }
          if (e.text) {
            finals.push({
              t,
              text: e.text,
              audioMs: e.audioMs,
              latencyMs: e.latencyMs,
              language: e.language,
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
