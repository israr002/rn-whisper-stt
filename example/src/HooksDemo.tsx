import { useEffect, useRef, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { toSRT, useModel, useTranscription } from 'tinyasr.rn';
import { SafeAreaView } from 'react-native-safe-area-context';
import { report, type BenchParams } from './Bench';

type Props = {
  onBack?: () => void;
  /** Test hook (`scenario=hooks`): records `file` for `seconds` without a tap and reports */
  test?: BenchParams;
};

/** The whole of a dictation screen with the two hooks: the model, the recording and its text */
export default function HooksDemo({ onBack, test }: Props) {
  const model = useModel(
    test?.model ? (test.model as 'en-es') : { language: 'en' }
  );
  const {
    text,
    partial,
    finals,
    isRecording,
    interrupted,
    error,
    start,
    stop,
  } = useTranscription();
  const [subtitles, setSubtitles] = useState(false);
  const partials = useRef(0);
  useEffect(() => {
    if (partial) partials.current += 1;
  }, [partial]);

  // The test hook's result is reported once the recording has stopped and rendered
  const [stopped, setStopped] = useState<string | undefined>();
  useEffect(() => {
    if (!test || !model.ready) return;
    const timer = {
      id: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    start({ audioFile: test.file || 'session.wav' })
      .then(() => {
        timer.id = setTimeout(
          () => stop().then(setStopped),
          (test.seconds || 60) * 1000
        );
      })
      .catch((e) => report({ error: `${e?.code}: ${e?.message}` }));
    return () => clearTimeout(timer.id);
    // Runs once, when the model is ready
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model.ready]);
  useEffect(() => {
    if (stopped === undefined) return;
    report({
      lib: 'tinyasr.rn',
      scenario: 'hooks',
      model: test?.model,
      loadMs: 0,
      events: [],
      partials: partials.current,
      stopText: stopped,
      text,
      isRecording,
      finals: finals.map((f) => ({
        text: f.text,
        audioMs: f.audioMs,
        latencyMs: f.latencyMs,
        language: f.language,
        words: f.words,
      })),
      srt: toSRT(finals),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopped]);
  useEffect(() => {
    if (test && model.error) {
      report({ error: `model: ${model.error.message}` });
    }
  }, [test, model.error]);

  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.top}>
        {model.error ? (
          <Text style={styles.status}>Failed: {model.error.message}</Text>
        ) : !model.ready ? (
          <Text style={styles.status}>
            {model.progress > 0 && model.progress < 1
              ? `Downloading model… ${Math.round(model.progress * 100)}%`
              : 'Preparing model…'}
          </Text>
        ) : (
          <TouchableOpacity
            style={styles.button}
            onPress={() => (isRecording ? stop() : start()).catch(() => {})}
          >
            <Text style={styles.buttonText}>
              {isRecording ? 'Stop' : 'Start'}
            </Text>
          </TouchableOpacity>
        )}
        {interrupted ? (
          <Text style={styles.status}>Paused by a call or another app</Text>
        ) : null}
        {error ? <Text style={styles.status}>{error.message}</Text> : null}
        {finals.length > 0 && !isRecording ? (
          <TouchableOpacity onPress={() => setSubtitles((on) => !on)}>
            <Text style={styles.link}>
              {subtitles ? 'Show the text' : 'Show as subtitles (SRT)'}
            </Text>
          </TouchableOpacity>
        ) : null}
        {onBack ? (
          <TouchableOpacity disabled={isRecording} onPress={onBack}>
            <Text style={styles.link}>Back</Text>
          </TouchableOpacity>
        ) : null}
      </View>
      <ScrollView contentContainerStyle={styles.body}>
        {subtitles ? (
          <Text style={styles.srt}>{toSRT(finals)}</Text>
        ) : (
          <Text style={styles.text}>
            {text}
            <Text style={styles.partial}>
              {partial ? (text ? ' ' : '') + partial : ''}
            </Text>
          </Text>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'white' },
  top: { alignItems: 'center', paddingVertical: 20 },
  button: {
    backgroundColor: 'teal',
    borderRadius: 30,
    paddingHorizontal: 32,
    paddingVertical: 14,
  },
  buttonText: { color: 'white', fontSize: 17 },
  status: { marginTop: 12, color: 'gray', fontSize: 14 },
  link: { marginTop: 12, color: 'teal', fontSize: 14 },
  body: { paddingHorizontal: 20, paddingVertical: 10 },
  text: { color: 'black', fontSize: 17, lineHeight: 26 },
  partial: { color: 'gray', fontStyle: 'italic' },
  srt: { color: 'black', fontSize: 13, lineHeight: 19 },
});
