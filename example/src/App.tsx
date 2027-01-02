import React, { useEffect, useRef, useState } from 'react';
import {
  Image,
  PermissionsAndroid,
  Platform,
  ScrollView,
  Settings,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { errorCodes, pick, types } from '@react-native-documents/picker';
import {
  addErrorListener,
  addTranscriptListener,
  cancelDownload,
  cancelTranscribeFile,
  deleteModel,
  downloadModel,
  init,
  requestMicrophonePermission,
  startRecording,
  stopRecording,
  transcribeFile,
} from 'tinyasr.rn';
// Pads for the status and navigation bars on both platforms: on Android 15+ apps draw edge to
// edge, and React Native's own SafeAreaView only handles iOS
import { SafeAreaView } from 'react-native-safe-area-context';
import Record from './record.png';
import RecordingWaves from './components/RecordingWaves';

type Segment = {
  key: string;
  session: number;
  text: string;
  isFinal: boolean;
  // Wall-clock estimates (ms) of when this utterance's speech started and ended
  startAt: number;
  endAt: number;
};

// A pause at least this long between utterances starts a new paragraph
const PARAGRAPH_PAUSE_MS = 2000;
// A paragraph this long also breaks at the next sentence end, so a monologue isn't one block
const PARAGRAPH_MAX_WORDS = 80;

// Each model downloads the first time one of its modes is picked (30 to 40 MB). Test hooks pick a
// mode by its index, so add new ones at the end
const MODES = [
  { label: 'English', model: 'en-es', language: 'en' },
  { label: 'Hindi', model: 'hi-ur', language: 'hi' },
  { label: 'Spanish', model: 'en-es', language: 'es' },
  { label: 'English or Spanish', model: 'en-es', language: 'auto' },
  { label: 'French or German', model: 'fr-de', language: 'auto' },
  { label: 'Russian', model: 'en-ru-uk', language: 'ru' },
  { label: 'Chinese', model: 'zh', language: 'zh-Hans' },
  { label: 'Japanese', model: 'ja', language: 'ja' },
  { label: 'Norwegian', model: 'nl-sv-no-da-is-af', language: 'no-Bokmål' },
] as const;

async function requestPermissions(): Promise<boolean> {
  const mic = await requestMicrophonePermission();
  if (Platform.OS === 'android' && Platform.Version >= 33) {
    // Lets the "Transcribing" notification show; recording works without it
    await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
    );
  }
  return mic;
}

/** Test hooks, from the iOS launch arguments or the Android deep link tinyasrbench://app?… */
type AppProps = {
  freshDownload?: boolean;
  modeIndex?: number;
  prompt?: string;
  /** Opens the screen written with the hooks (src/HooksDemo.tsx) */
  onOpenHooks?: () => void;
};

function App({
  onOpenHooks,
  prompt = Platform.OS === 'ios'
    ? Settings.get('prompt') || undefined
    : undefined,
  freshDownload = Platform.OS === 'ios' && !!Settings.get('freshDownload'),
  modeIndex: initialMode = Platform.OS === 'ios'
    ? Number(Settings.get('modeIndex')) || 0
    : 0,
}: AppProps): React.JSX.Element {
  const [status, setStatus] = useState('Preparing model…');
  const [ready, setReady] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [recording, setRecording] = useState(false);
  const [fileRunning, setFileRunning] = useState(false);
  const [segments, setSegments] = useState<Segment[]>([]);
  // Test hook: `-modeIndex 4` (iOS) or modeIndex=4 (Android) starts in that mode
  const [modeIndex, setModeIndex] = useState(initialMode);
  const mode = MODES[modeIndex]!;
  const session = useRef(0);
  const scroll = useRef<ScrollView>(null);

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setFailed(false);
    setStatus('Preparing model…');
    (async () => {
      try {
        // Test hook: `-freshDownload 1` (iOS) or freshDownload=1 (Android) deletes the model
        // first, to test downloads
        if (attempt === 0 && freshDownload) {
          await deleteModel(mode.model);
        }
        // Downloads once, then loads from app storage. A dropped connection is retried and
        // continues where it stopped.
        await downloadModel(mode.model, (e) => {
          setDownloading(true);
          setStatus(
            e.progress >= 0
              ? `Downloading model… ${Math.round(e.progress * 100)}% (${Math.round(e.bytesWritten / 1e6)} of ${Math.round(e.totalBytes / 1e6)} MB)`
              : 'Downloading model…'
          );
        });
        setDownloading(false);
        if (cancelled) {
          return;
        }
        setStatus('Loading model…');
        await init({ model: mode.model });
        if (!cancelled) {
          setStatus('');
          setReady(true);
        }
      } catch (e: any) {
        setDownloading(false);
        setFailed(true);
        setStatus(
          e.code === 'E_CANCELLED'
            ? 'Download cancelled'
            : `Failed: ${e.message}`
        );
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode.model, attempt]);

  useEffect(() => {
    const sub = addTranscriptListener((e) => {
      const key = `${session.current}-${e.id}`;
      setSegments((prev) => {
        const rest = prev.filter((s) => s.key !== key);
        // An empty final means the segment was noise: drop its partial
        if (e.isFinal && !e.text) {
          return rest;
        }
        const index = prev.findIndex((s) => s.key === key);
        // latencyMs is measured from the end of the audio, which is audioMs long
        const endAt = Date.now() - e.latencyMs;
        const next = {
          key,
          session: session.current,
          text: e.text,
          isFinal: e.isFinal,
          startAt: Math.min(
            endAt - e.audioMs,
            prev[index]?.startAt ?? Infinity
          ),
          endAt,
        };
        if (index === -1) {
          return [...prev, next];
        }
        rest.splice(index, 0, next);
        return rest;
      });
    });
    const errSub = addErrorListener((e) =>
      console.warn('Transcription error', e.code, e.message)
    );
    return () => {
      sub.remove();
      errSub.remove();
    };
  }, []);

  // Test hook for headless simulator runs: launch with `-autoRecordSeconds 15` (iOS launch arguments
  // are readable through Settings) to record for that long without tapping
  useEffect(() => {
    const seconds =
      Platform.OS === 'ios' ? Number(Settings.get('autoRecordSeconds')) : 0;
    if (!ready || !(seconds > 0)) {
      return;
    }
    session.current += 1;
    setRecording(true);
    requestPermissions()
      .then(() => startRecording({ language: mode.language }))
      .then(
        () =>
          new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000))
      )
      .then(() => stopRecording())
      .catch((e) => {
        console.error('autoRecord failed', e?.message, e?.stack);
        setStatus(`Failed: ${e.message}`);
      })
      .finally(() => setRecording(false));
    // Runs once per model load; the language is fixed by the launch arguments
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  const toggleRecording = async () => {
    if (!ready) {
      return;
    }
    if (recording) {
      setRecording(false);
      // Resolves after the last utterance is transcribed; segments already arrived as events
      await stopRecording();
      return;
    }
    if (!(await requestPermissions())) {
      setStatus('Microphone permission is required');
      return;
    }
    session.current += 1;
    setRecording(true);
    try {
      // prompt (optional), e.g. 'Israr Khan, Zerodha', helps with names it may misspell
      await startRecording({ language: mode.language, prompt });
    } catch (e: any) {
      setRecording(false);
      setStatus(`Failed: ${e.message}`);
    }
  };

  // A recording from the phone's files, transcribed much faster than it plays
  const transcribePickedFile = async () => {
    let uri: string;
    let name: string;
    try {
      const [picked] = await pick({ type: [types.audio] });
      uri = picked.uri;
      name = picked.name ?? 'the file';
    } catch (e: any) {
      if (e.code !== errorCodes.OPERATION_CANCELED) {
        setStatus(`Failed: ${e.message}`);
      }
      return;
    }
    session.current += 1;
    const run = session.current;
    // Segments are placed on the clock as if the file started playing now, so pauses in the
    // file start new paragraphs as they do in a recording
    const base = Date.now();
    setFileRunning(true);
    setStatus(`Transcribing ${name}…`);
    try {
      const result = await transcribeFile(
        uri,
        { language: mode.language, prompt },
        ({ progress, segment }) => {
          if (progress >= 0) {
            setStatus(`Transcribing ${name}… ${Math.round(progress * 100)}%`);
          }
          if (segment) {
            setSegments((prev) => [
              ...prev,
              {
                key: `${run}-${segment.startMs}`,
                session: run,
                text: segment.text,
                isFinal: true,
                startAt: base + segment.startMs,
                endAt: base + segment.endMs,
              },
            ]);
          }
        }
      );
      setStatus(
        `${Math.round(result.audioMs / 1000)} s of audio in ${(result.elapsedMs / 1000).toFixed(1)} s`
      );
    } catch (e: any) {
      setStatus(
        e.code === 'E_CANCELLED' ? 'Cancelled' : `Failed: ${e.message}`
      );
    } finally {
      setFileRunning(false);
    }
  };

  return (
    <SafeAreaView style={styles.mainContainer}>
      <StatusBar barStyle={'dark-content'} backgroundColor={'white'} />
      <View style={styles.container}>
        <View style={styles.recorderContainer}>
          <RecordingWaves recording={recording} />
          <TouchableOpacity
            style={[
              styles.button,
              (!ready || fileRunning) && styles.buttonDisabled,
            ]}
            onPress={toggleRecording}
            disabled={!ready || fileRunning}
          >
            {recording ? (
              <View style={styles.stopIcon} />
            ) : (
              <Image source={Record} style={styles.icon} />
            )}
          </TouchableOpacity>
          {status ? <Text style={styles.status}>{status}</Text> : null}
          {downloading ? (
            <TouchableOpacity onPress={() => cancelDownload(mode.model)}>
              <Text style={styles.mode}>Cancel download</Text>
            </TouchableOpacity>
          ) : failed ? (
            <TouchableOpacity onPress={() => setAttempt((n) => n + 1)}>
              <Text style={styles.mode}>Retry</Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity
            disabled={recording || fileRunning}
            onPress={() => setModeIndex((i) => (i + 1) % MODES.length)}
          >
            <Text style={styles.mode}>
              Language: {mode.label} (tap to change)
            </Text>
          </TouchableOpacity>
          {fileRunning ? (
            <TouchableOpacity onPress={() => cancelTranscribeFile()}>
              <Text style={styles.mode}>Cancel</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              disabled={!ready || recording}
              onPress={transcribePickedFile}
            >
              <Text style={styles.mode}>Transcribe an audio file</Text>
            </TouchableOpacity>
          )}
          {onOpenHooks ? (
            <TouchableOpacity
              disabled={recording || fileRunning}
              onPress={onOpenHooks}
            >
              <Text style={styles.mode}>The same with hooks</Text>
            </TouchableOpacity>
          ) : null}
        </View>
        {/* One running transcript: a new paragraph after a pause or a long stretch of speech */}
        <ScrollView
          ref={scroll}
          contentContainerStyle={styles.transcriptContainer}
          onContentSizeChange={() =>
            scroll.current?.scrollToEnd({ animated: true })
          }
        >
          <Text style={styles.transcript}>
            {paragraphBreaks(segments).map((newParagraph, i) => {
              const item = segments[i]!;
              const separator = i === 0 ? '' : newParagraph ? '\n\n' : ' ';
              return (
                <Text
                  key={item.key}
                  style={!item.isFinal ? styles.partialText : undefined}
                >
                  {separator + item.text}
                </Text>
              );
            })}
          </Text>
        </ScrollView>
      </View>
    </SafeAreaView>
  );
}

/** For each segment, whether it starts a new paragraph */
function paragraphBreaks(segments: Segment[]): boolean[] {
  let words = 0;
  return segments.map((item, i) => {
    const prev = segments[i - 1];
    const newParagraph =
      !prev ||
      prev.session !== item.session ||
      item.startAt - prev.endAt >= PARAGRAPH_PAUSE_MS ||
      (words >= PARAGRAPH_MAX_WORDS && /[.?!]$/.test(prev.text.trim()));
    words = (newParagraph ? 0 : words) + item.text.split(/\s+/).length;
    return newParagraph;
  });
}

const styles = StyleSheet.create({
  mainContainer: {
    flex: 1,
    backgroundColor: 'white',
  },
  container: {
    flex: 1,
    backgroundColor: 'white',
  },
  recorderContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 20,
  },
  button: {
    borderRadius: 30,
    backgroundColor: 'teal',
    height: 60,
    width: 60,
    alignItems: 'center',
    justifyContent: 'center',
  },
  icon: {
    height: 30,
    width: 30,
    tintColor: 'white',
  },
  buttonDisabled: {
    opacity: 0.4,
  },
  status: {
    marginTop: 12,
    color: 'gray',
    fontSize: 14,
  },
  mode: {
    marginTop: 12,
    color: 'teal',
    fontSize: 14,
  },
  stopIcon: {
    height: 20,
    width: 20,
    backgroundColor: 'white',
  },
  transcriptContainer: {
    paddingHorizontal: 20,
    paddingVertical: 10,
  },
  transcript: {
    color: 'black',
    fontSize: 17,
    lineHeight: 26,
  },
  partialText: {
    color: 'gray',
    fontStyle: 'italic',
  },
});

export default App;
