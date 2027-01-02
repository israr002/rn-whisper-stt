# tinyasr.rn

[![npm version](https://img.shields.io/npm/v/tinyasr.rn.svg)](https://www.npmjs.com/package/tinyasr.rn)
[![CI](https://github.com/israr002/tinyasr.rn/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/israr002/tinyasr.rn/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**TinyASR for React Native.** Continuous, offline speech-to-text that doesn't stop after a pause or a minute, even with the screen locked. Powered by [TinyASR](https://github.com/dkaraush/tinyasr), an open-source recognizer whose models Telegram publishes.

- **Live transcription**: text appears while people speak and is finalized at each pause
- **On-device and offline**: audio never leaves the phone
- **Small**: a 32 MB model download, and about 1 MB of native code per processor type plus 7 MB of bundled models
- **Built for long sessions**: keeps transcribing with the app in the background or the screen locked, on Android and iOS, and resumes by itself after a phone call
- **English, Spanish, French, German, Arabic, Hindi and Urdu**, with optional language detection for each sentence. Models for over 60 more languages can be downloaded too, measured on test sentences in [Performance](#performance)
- **Recordings too**: transcribes an audio file (WAV, M4A, MP3) many times faster than it plays, with a time for every sentence and word
- **A time for every word**, live as well as in files, and subtitles (SRT, WebVTT) from them
- **React hooks**: `useModel()` and `useTranscription()` for a working screen in a few lines
- **iOS and Android**, React Native New Architecture (TurboModule)

<p align="center">
  <img width="260" src="https://raw.githubusercontent.com/israr002/tinyasr.rn/main/docs/demo.gif" alt="The example app on an Android phone writing text while someone speaks">
  <br>
  <sub>The example app on a vivo V2231 at real speed. Grey text is still being spoken; black text is final.</sub>
</p>

This is an independent project. It is not made by, or affiliated with, Telegram or the authors of TinyASR.

## How it works

```
mic (16 kHz) → Silero VAD → utterances cut at pauses → TinyASR → partial / final text events
```

- **Voice activity detection** ([Silero VAD](https://github.com/snakers4/silero-vad)) splits speech at natural pauses, so TinyASR always sees whole phrases.
- **Partials** re-transcribe the in-progress utterance whenever the worker is idle. When the speaker pauses, the latest partial usually already covers everything, so the final arrives almost immediately.
- Everything runs on the CPU, so it works the same way in the background, where iOS doesn't allow GPU work.

## Coming from expo-speech-recognition?

[expo-speech-recognition](https://github.com/jamsch/expo-speech-recognition) uses the phone's built-in recognizer. It adds no model to download and is a good fit for short commands and dictation. This library runs its own model, which suits long or private recordings better:

| | expo-speech-recognition | tinyasr.rn |
|---|---|---|
| Recognizer | The system's (Apple, Google), so results vary by device | The same model on every phone |
| Continuous recognition | `continuous: true`; not on Android 12 and below | Always, on every supported Android version |
| Offline | Optional; depends on the device and language | Always, after one model download |
| Languages | Many | Over 70 in 38 models, see [Models](#models) |
| Added download | None | 30 to 40 MB per model |
| Expo | Config plugin, development build | Config plugin, development build |

The calls map closely:

| expo-speech-recognition | tinyasr.rn |
|---|---|
| `requestPermissionsAsync()` | `requestMicrophonePermission()` (no separate speech-recognition permission) |
| `start({ lang: 'en-US', interimResults: true, continuous: true })` | `downloadModel()` and `init()` once, then `startRecording({ language: 'en' })` |
| `result` event, `isFinal` | `addTranscriptListener(({ id, text, isFinal }) => ...)` |
| `error` event | `addErrorListener(...)` |
| `contextualStrings: ['Kubernetes']` | `prompt: 'Kubernetes'` |
| `stop()` | `stopRecording()`, which also returns the full transcript |

Languages are codes like `"en"`, not locales (`"en-US"`).

## Installation

```sh
npm install tinyasr.rn
# or
yarn add tinyasr.rn
```

It requires the React Native New Architecture (the default since 0.76) and does not work in Expo Go.

### Expo

It works in an Expo [development build](https://docs.expo.dev/develop/development-builds/introduction/), not in Expo Go. Add the config plugin to `app.json`:

```json
{
  "expo": {
    "plugins": ["tinyasr.rn"]
  }
}
```

Then rebuild the native app (`npx expo prebuild` and `npx expo run:ios` / `run:android`, or an EAS build). On iOS the plugin sets the microphone permission text and the `audio` background mode. Android needs no configuration for background recording. To change the defaults:

```json
["tinyasr.rn", {
  "microphonePermission": "Used to transcribe your notes.",
  "backgroundAudio": false
}]
```

`backgroundAudio: false` is for apps that only record while they are on screen. It leaves out the iOS background mode, and on Android the recording service and its `FOREGROUND_SERVICE_MICROPHONE` permission. Run `npx expo prebuild --clean` after changing it. See [Recording only in the foreground](#recording-only-in-the-foreground).

### iOS

```sh
cd ios && pod install
```

Add to your app's `Info.plist`:

```xml
<!-- Required: shown in the microphone permission prompt -->
<key>NSMicrophoneUsageDescription</key>
<string>Used to transcribe speech on your device.</string>
<!-- Optional: keep transcribing in the background / with the screen locked -->
<key>UIBackgroundModes</key>
<array>
  <string>audio</string>
</array>
```

TinyASR ships prebuilt inside the package, so no extra build tools are needed. Minimum iOS 15.1.

### Android

Rebuild your app (`npx react-native run-android`). Minimum Android 7.0 (API 24). The library's manifest adds `RECORD_AUDIO`, `INTERNET` (model download), the microphone foreground-service permissions, `WAKE_LOCK` and `POST_NOTIFICATIONS`. On Android 13+, also request `POST_NOTIFICATIONS` so the "Transcribing" notification shows (recording works without it).

## Usage

### The short way: hooks

```tsx
import { Button, Text, View } from 'react-native';
import { useModel, useTranscription } from 'tinyasr.rn';

export function Dictation() {
  // Downloads the model for the language the first time (~32 MB), then loads it
  const model = useModel({ language: 'en' });
  const { text, partial, isRecording, start, stop } = useTranscription();

  if (!model.ready) {
    return <Text>Getting the model: {Math.round(model.progress * 100)}%</Text>;
  }
  return (
    <View>
      <Text>{text} {partial}</Text>
      <Button title={isRecording ? 'Stop' : 'Start'} onPress={isRecording ? stop : start} />
    </View>
  );
}
```

`start()` asks for the microphone the first time. The recording keeps going in the background and with the screen locked, and stops when the component goes away. More in [Hooks](#hooks). The steps below do the same with plain functions, for code outside components.

### 1. Load a model (once)

```tsx
import { downloadModel, init } from 'tinyasr.rn';

// Downloads the model for the language the first time (~32 MB, kept in app storage), then loads it
await downloadModel({ language: 'en' }, (e) =>
  console.log(`${Math.round(e.progress * 100)}%`)
);
await init({ language: 'en' });
```

For several languages in one conversation, pass `{ languages: ['en', 'es'] }` to both; see [Languages](#languages).

### 2a. Live transcription from the microphone

```tsx
import {
  addTranscriptListener,
  requestMicrophonePermission,
  startRecording,
  stopRecording,
} from 'tinyasr.rn';

const sub = addTranscriptListener(({ id, text, isFinal }) => {
  // A partial (isFinal: false) is replaced by the final with the same id
  console.log(id, isFinal ? 'final' : 'partial', text);
});

// Asks for microphone access the first time, on iOS and Android
if (await requestMicrophonePermission()) {
  await startRecording();
}
// ... keeps going through pauses, in the background and with the screen locked
const fullTranscript = await stopRecording();
sub.remove();
```

### 2b. An audio file

```tsx
import { transcribeFile } from 'tinyasr.rn';

// WAV, M4A, MP3 and more; runs many times faster than the recording plays
const result = await transcribeFile('/path/to/meeting.m4a');
console.log(result.text); // the whole transcript

for (const { text, startMs, endMs, words } of result.segments) {
  // One sentence with its place in the recording; `words` has a time for each word
  console.log(startMs, endMs, text, words.length);
}
```

More on files, with progress and cancelling, in [Transcribing a file](#transcribing-a-file). See [`example/src/App.tsx`](example/src/App.tsx) for a complete app that does both.

## API

| Function | Description |
|---|---|
| `downloadModel(model?, onProgress?)` | Downloads a model once and resolves with its path. `model` is a name, `{ language: 'hi' }` for the model of a language, or `{ languages: ['en', 'ru'] }` for the model that has them all. Does nothing if it's already downloaded. If the connection drops it retries and continues where it stopped; see [Models](#models). |
| `cancelDownload(model)` | Cancels a running download: `downloadModel()` rejects with `E_CANCELLED`, and the partial file is deleted. |
| `getModelPath(model?)` | Path of a downloaded model, or `null`. |
| `deleteModel(model)` | Deletes a downloaded model (and cancels a download of it in progress). |
| `init({ model?, language?, languages?, modelPath? })` | Loads a registry model (default `en-es`), the model of one or several languages, or your own `.tzf` file. `language` and `languages` become the default for recordings and files. |
| `modelForLanguage(language)` | The name of the model a language, or a list of languages, would use, or `undefined`. |
| `isInitialized()` | Whether a model is loaded. |
| `release()` | Frees the model. |
| `requestMicrophonePermission()` | Asks for microphone access if not decided yet; resolves with whether it's granted. |
| `startRecording(options?)` | Starts continuous transcription. Needs microphone permission. |
| `stopRecording()` | Stops, waits for the last utterance and resolves with the full transcript. |
| `isRecording()` | Whether a recording session is active. |
| `transcribeFile(path, options?, onProgress?)` | Transcribes an audio file without playing it; resolves with `{ text, segments, language, audioMs, elapsedMs }`. See [Transcribing a file](#transcribing-a-file). |
| `cancelTranscribeFile()` | Cancels the running `transcribeFile()`, which rejects with `E_CANCELLED`. Resolves with whether one was running. |
| `addTranscriptListener(cb)` | `{ id, text, isFinal, audioMs, latencyMs, language, words }` per partial/final. See [Word times](#word-times). |
| `addErrorListener(cb)` | `{ code, message }` for errors during recording. |
| `useModel(choice?)` | Hook: downloads and loads a model; `{ ready, progress, error }`. See [Hooks](#hooks). |
| `useTranscription(options?)` | Hook: live transcription in a component; `{ text, partial, finals, isRecording, interrupted, error, start, stop, reset }`. |
| `toSRT(source, options?)`, `toVTT(source, options?)` | Subtitles from a file result or from the final events of a recording. See [Subtitles](#subtitles). |
| `addRecordingStateListener(cb)` | `{ state: 'interrupted' \| 'resumed' }`: the system took the microphone (a phone call, Siri, an alarm, another app) and later gave it back. Recording pauses and then resumes by itself, so no restart is needed. Android 10+ and iOS. |

### Hooks

`useModel(choice?)` takes what `downloadModel()` takes: `{ language: 'hi' }`, `{ languages: ['en', 'es'] }`, or a model's name. It returns:

| Field | |
|---|---|
| `ready` | The model is downloaded and loaded |
| `progress` | 0..1 of the download, or -1 when the server didn't send a size |
| `error` | Why it isn't ready, with `code` as for the functions |

The model stays loaded when the component goes away; call `release()` to free it.

`useTranscription(options?)` takes the [recording options](#recording-options), which `start(options)` can override for one recording. It returns:

| Field | |
|---|---|
| `text` | The finished sentences so far |
| `partial` | What is being said now; it can still change |
| `finals` | The final event of each sentence, with its `words`, `language` and `latencyMs` |
| `isRecording` | |
| `interrupted` | The system has taken the microphone (a phone call, Siri, an alarm); recording resumes by itself |
| `error` | The last thing that went wrong, with `code` |
| `start(options?)` | Asks for the microphone if needed, clears the text and starts |
| `stop()` | Stops and resolves with the whole transcript |
| `reset()` | Clears the text |

One recording runs at a time, so use it in one component at a time.

### Subtitles

`toSRT()` and `toVTT()` turn word times into subtitle files, from a file or from a live recording:

```ts
import { toSRT, toVTT, transcribeFile } from 'tinyasr.rn';

const result = await transcribeFile('/path/to/talk.m4a');
const srt = toSRT(result); // "1\n00:00:01,520 --> 00:00:04,980\nMr. Quilter is the apostle..."
const vtt = toVTT(result, { maxChars: 42 });

// Live: the finals of useTranscription(), or the final events you collected
const live = toSRT(finals);
```

A long sentence is split at word boundaries into subtitles of at most `maxChars` characters (default 80) and `maxDurationMs` (default 7000): into parts of about the same length, after a comma or a full stop where one is near the middle. The functions return text; write it to a file with the file library your app already uses.

### Word times

Every transcript event has the words of its text with the time each one is spoken, for captions, highlighting the word being said, or jumping to a place in a recording you keep:

```ts
addTranscriptListener(({ isFinal, words }) => {
  if (isFinal) console.log(words); // [{ text: 'Hello,', startMs: 1520, endMs: 1840 }, ...]
});
```

- Times count the audio recorded since `startRecording()`, in milliseconds. Time during which the system had taken the microphone away, for example for a phone call, isn't counted.
- Punctuation stays attached to its word. In languages written without spaces, a word is often one character.
- A partial has the words found so far, and they can still change; keep the ones of the final.
- On a 3-minute test recording the times agreed with those from `transcribeFile()` on the same audio: within 16 ms for half the words, and within 0.2 s for all of them.

### Recording options

| Option | Default | Description |
|---|---|---|
| `language` | what `init()` was given, else the model's first | Spoken language: a code of the loaded model (`"en"`, `"es"`, `"zh-Hans"`, or short, `"zh"`), or `"auto"`. See [Languages](#languages). |
| `languages` | the model's | With `"auto"`: the languages to choose from, e.g. `["en", "es"]`. |
| `prompt` | none | Names and terms you expect, e.g. `"Israr Khan, Zerodha, Kubernetes"`. See below. |
| `endSilenceMs` | `700` | Pause that ends an utterance. Lower gives faster finals but more fragmented sentences. |
| `livePartials` | `true` | Emit partial results while someone is speaking. |
| `partialIntervalMs` | `600` | Minimum time between partials. |
| `speechThreshold` / `silenceThreshold` | `0.45` / `0.3` | VAD sensitivity (speech start / end). |
| `preRollMs` | `800` | Audio kept from before speech onset, so soft starts aren't cut. |
| `minUtteranceMs` | `1000` | Shorter utterances are merged with the next one. |
| `maxUtteranceMs` | `20000` | Forced cut for very long monologues. |
| `foregroundService` | `true` | Android: keep transcribing in the background / screen off. `false` if the app [leaves the service out](#recording-only-in-the-foreground). (iOS: see [Background recording](#background-recording).) |
| `notificationTitle` / `notificationText` | `"Transcribing"` / `"Listening and transcribing on device"` | Android: text of the foreground-service notification. |
| `audioFile` | none | Transcribe a 16 kHz mono 16-bit WAV file instead of the microphone. It is fed in real time, as if spoken, so a 1-minute file takes a minute: meant for tests and demos (for real files, see [Transcribing a file](#transcribing-a-file)). A relative path is resolved in the app's Documents folder (iOS) or external files folder (Android); absolute paths and `file://` URLs also work. No microphone permission is needed. |

### Names and terms (`prompt`)

Speech recognizers misspell rare names. Pass the ones you expect, separated by commas, and they are preferred over similar-sounding words:

```ts
await startRecording({ prompt: 'Israr Khan, Zerodha, Kubernetes' });
```

On 200 English test sentences (FLEURS), each run with its own names plus five unrelated ones, 232 of 263 names came out right instead of 200, and none of the unrelated names appeared in the text.

### Languages

The shortest way is to name the language and let the library pick the model:

```ts
await downloadModel({ language: 'hi' });
await init({ language: 'hi' }); // loads `hi-ur`
await startRecording(); // Hindi
```

For a conversation in more than one language, name them all. The library picks the model that has them, and detects the language of each sentence:

```ts
await downloadModel({ languages: ['en', 'ru'] });
await init({ languages: ['en', 'ru'] }); // loads `en-ru-uk`
await startRecording(); // English or Russian, detected for each sentence
```

- The languages have to be together in one [model](#models). If they aren't (English and Hindi, say), `init()` rejects with `E_MODEL` and says which model has which.
- What `init()` was given is the default for every recording and file after it. One call can still say otherwise: `startRecording({ language: 'ru' })`.
- Short codes work everywhere: `'zh'` for `zh-Hans`, `'no'` for `no-Bokmål`.
- Where several models have a language, it picks one of the four tested on phones, or else the model with the fewest other languages: `modelForLanguage('en')` is `'en-es'`. A later version may choose differently, for example when a better model is published, and the app would then download that one. To stay on one model, name it.

Naming the model is the other way. Each [model](#models) knows one group of languages, and you pass the one that is spoken:

```ts
await downloadModel('fr-de');
await init({ model: 'fr-de' });

await startRecording({ language: 'de' }); // known language: the most reliable
await startRecording({ language: 'auto' }); // French or German, detected for each sentence
```

With `"auto"`, each utterance is detected separately, so a conversation can switch languages between sentences, and every transcript event says which language it was transcribed as (`language`). Detection runs on the phone too. When an utterance is too short to tell, the library reuses the last language it detected with confidence.

- It chooses among the loaded model's languages only. To go from, say, English to Hindi, load the other model with `init()`.
- Some codes are longer than two letters, such as `zh-Hans` and `ku-Sorani`: the [Models](#models) tables list them.
- **Hindi and Urdu sound almost the same**, and detection confuses them often (about 1 in 4 test sentences). Set `language: 'hi'` or `'ur'` if you can.

### Transcribing a file

`transcribeFile()` reads a recording and transcribes it as fast as the phone can, instead of at speaking speed. It needs a loaded model, but no microphone permission:

```ts
import { transcribeFile, cancelTranscribeFile } from 'tinyasr.rn';

const { text, segments, language } = await transcribeFile(
  '/path/to/meeting.m4a',
  { language: 'en', prompt: 'Israr Khan, Zerodha' },
  ({ progress, segment }) => {
    // progress: 0..1; segment: { text, startMs, endMs, words } when a sentence is ready
  }
);
```

The file is decoded and recognized a few seconds at a time, so a long recording needs no more memory than a short one. Each segment is a sentence, or a part of a long one, with its start and end in the file, and `words`: each word as `{ text, startMs, endMs }`, for subtitles or for highlighting text as the audio plays.

| | Android | iOS |
|---|---|---|
| Decoded by | `MediaExtractor` and `MediaCodec` | `AVAudioFile` |
| Formats | WAV, M4A/MP4 (AAC), MP3, and what else the device's decoders read (OGG Vorbis, FLAC; Opus on Android 10+) | WAV, M4A (AAC, Apple Lossless), MP3, and Core Audio's other formats (AIFF, CAF, FLAC); not OGG |
| `path` | Absolute path, `file://` URL, `content://` URI, or relative to the app's external files folder | Absolute path, `file://` URL, or relative to the app's Documents folder |

Any sample rate and channel count: the audio is mixed to mono and resampled to 16 kHz. A video file works too: its audio track is read (tested with an MP4 on both platforms).

Options are `language`, `languages` and `prompt`, as for a recording. The difference is `language: 'auto'`: the language is detected once, from the first 30 seconds, and used for the whole file.

- **One at a time, and not while recording.** `transcribeFile()` rejects with `E_ALREADY_RECORDING` during a recording and with `E_BUSY` during another file. While a file runs, `startRecording()`, `init()` and `release()` reject with `E_BUSY`: wait for it or cancel it.
- **Cancelling** takes effect after the sentence being recognized, and leaves the model loaded.
- **Foreground only.** There is no background service for files yet, so keep the app on screen until it is done. When the app left the screen on a vivo phone, the system paused it, and the file carried on and finished once the app was opened again.
- `progress` is `-1` when the file doesn't state its length.
- A file that is missing, has no audio, or is in a format the platform can't decode rejects with `E_FILE`.

Time taken, in the example app with the `en-es` model:

| Recording | iPhone 13 Pro | vivo V2231 (2023) | Redmi Note 5 Pro (2018) |
|---|---|---|---|
| 3 minutes, WAV | 3 s | 8 s | 29 s |
| 3 minutes, M4A | 3 s | 16 s | 29 s |
| 30 minutes, M4A | 29 s | about 3 min | about 5 min |
| 1 hour, M4A | 60 s | about 7 min | about 14 min |

On Android a compressed file is decoded by the phone's own decoder while the text is worked out. On the Redmi that costs no extra time; on the vivo its AAC decoder is the slower of the two, so M4A takes longer than WAV there. Memory use didn't grow with the length of the recording.

### Error codes

`E_UNSUPPORTED`, `E_NOT_INITIALIZED`, `E_MODEL`, `E_DOWNLOAD`, `E_CANCELLED`, `E_PERMISSION`, `E_ALREADY_RECORDING`, `E_RECORDING`, `E_FILE`, `E_BUSY`. Promises reject with these as `error.code`.

- `E_FILE`: `transcribeFile()` can't read the file as audio.
- `E_BUSY`: a file is being transcribed, so recording and loading or releasing a model have to wait.

## Models

| Model | Languages | Download |
|---|---|---|
| `en-es` (default) | English, Spanish | 32 MB |
| `fr-de` | French, German | 32 MB |
| `ar` | Arabic | 31 MB |
| `hi-ur` | Hindi, Urdu | 32 MB |

The four models above are the ones tested in depth on phones: long sessions, background recording and timing. These are also available. Each was run on test sentences on a computer, with the results under [Performance](#performance), and Russian, Chinese and Japanese were also checked on an iPhone simulator and two Android phones. Use the code in brackets as `language`; the first one is the default:

| Model | Languages | Download |
|---|---|---|
| `am` | Amharic (`am`) | 37 MB |
| `be` | Belarusian (`be`) | 37 MB |
| `bg-sr-hr-bs-sl-mk` | Bulgarian (`bg`), Serbian (`sr`), Croatian (`hr`), Bosnian (`bs`), Slovenian (`sl`), Macedonian (`mk`) | 37 MB |
| `bn` | Bengali (`bn`) | 36 MB |
| `el` | Greek (`el`) | 36 MB |
| `en-fa` | English (`en`), Persian (`fa`) | 30 MB |
| `en-km` | English (`en`), Khmer (`km`) | 30 MB |
| `en-ru-uk` | English (`en`), Russian (`ru`), Ukrainian (`uk`) | 33 MB |
| `fa` | Persian (`fa`) | 36 MB |
| `gu-bn-pa-si-or-as` | Gujarati (`gu`), Bengali (`bn`), Punjabi (`pa`), Sinhala (`si`), Odia (`or`), Assamese (`as`) | 38 MB |
| `he` | Hebrew (`he`) | 38 MB |
| `hu-fi-et` | Hungarian (`hu`), Finnish (`fi`), Estonian (`et`) | 38 MB |
| `id-ms` | Indonesian (`id`), Malay (`ms`) | 31 MB |
| `ja` | Japanese (`ja`) | 39 MB |
| `ka-hy` | Georgian (`ka`), Armenian (`hy`) | 37 MB |
| `kk-ky` | Kazakh (`kk`), Kyrgyz (`ky`) | 38 MB |
| `ko` | Korean (`ko`) | 38 MB |
| `ku` | Kurmanji Kurdish (`ku-Kurmanji`), Sorani Kurdish (`ku-Sorani`) | 37 MB |
| `lt-lv` | Lithuanian (`lt`), Latvian (`lv`) | 37 MB |
| `mn` | Mongolian (`mn`) | 37 MB |
| `my` | Burmese (`my`) | 36 MB |
| `nl-sv-no-da-is-af` | Dutch (`nl`), Swedish (`sv`), Norwegian (`no-Bokmål`), Danish (`da`), Icelandic (`is`), Afrikaans (`af`) | 38 MB |
| `pl-cs-sk` | Polish (`pl`), Czech (`cs`), Slovak (`sk`) | 32 MB |
| `ro-sq` | Romanian (`ro`), Albanian (`sq`) | 37 MB |
| `ta-te-kn-ml` | Tamil (`ta`), Telugu (`te`), Kannada (`kn`), Malayalam (`ml`) | 39 MB |
| `tg` | Tajik (`tg`) | 37 MB |
| `th-lo` | Thai (`th`), Lao (`lo`) | 37 MB |
| `tk` | Turkmen (`tk`) | 37 MB |
| `tr-az` | Turkish (`tr`), Azerbaijani (`az`) | 31 MB |
| `tt-ba` | Tatar (`tt`), Bashkir (`ba`) | 38 MB |
| `uz` | Uzbek (`uz-Latn`), English (`en`) | 34 MB |
| `vi` | Vietnamese (`vi`) | 37 MB |
| `yue` | Cantonese (`yue`) | 40 MB |
| `zh` | Chinese (`zh-Hans`) | 37 MB |

Some model files have more codes than the tables show, which `language` also takes:

- `en-es` also has Italian (`it`) and Portuguese (`pt`), and `hi-ur` has Marathi (`mr`). `"auto"` leaves them out unless you name them: `languages: ['en', 'es', 'it', 'pt']`.
- Another script or form of a language: `zh-Hant` (Traditional Chinese), `sr_latn` (Serbian in Latin script), `uz-Cyrl` (Uzbek in Cyrillic), `ja-Hira` and `ja-Kana` (Japanese in kana), `no-Nynorsk`.
- If you pass a code the loaded model doesn't have, the error lists the ones it has.

All of them are [TinyASR's models](https://huggingface.co/TelegramMessenger/TinyASR). Models are downloaded at runtime when you call `downloadModel()` (nothing is downloaded automatically) and kept in app storage, excluded from iCloud backup. `onProgress` gets `{ bytesWritten, totalBytes, progress }` for a progress bar; the example app shows one with a cancel button.

If the connection drops (a timeout, Wi-Fi lost, airplane mode), the download retries and continues from the bytes it already has. After about 30 s without progress it gives up with `E_DOWNLOAD`, but keeps what it downloaded: calling `downloadModel()` again continues from there.

To bundle a model with your app instead of downloading it, unpack it and pass `init({ modelPath })`.

## Background recording

### iOS

With `audio` in `UIBackgroundModes` (see [Installation](#ios)), recording continues with the app in the background or the screen locked. As on Android, start recording while the app is in the foreground. Live partials pause in the background, since nobody can see them; final text keeps arriving.

### Android

With `foregroundService: true`, a microphone foreground service shows a "Transcribing" notification and holds a partial wake lock. Transcription then continues with the app in the background or the screen off. Recording must be **started while the app is in the foreground**, which is an Android requirement.

Many phones confine background apps to their slow CPU cores even with a foreground service. The library checks which cores it may use before each run, adapts its thread count, and then transcribes only finished utterances.

### Store requirements

- **Google Play:** apps that target Android 14 or later must declare their foreground service types in the Play Console and explain why they need them. For this library that is the microphone type.
- **App Store:** Apple can reject apps that enable the `audio` background mode without a feature that really uses it.

### Recording only in the foreground

If your app doesn't need background recording, leave it out. With Expo, set `backgroundAudio: false` in the [plugin](#expo). Without Expo, don't add `audio` to `UIBackgroundModes`, and remove the service in your app's `AndroidManifest.xml`:

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE"
        tools:node="remove" />
    <application>
        <service android:name="com.tinyasrrn.recorder.RecordingService"
            tools:node="remove" />
    </application>
</manifest>
```

This removes the permission from the whole app, so keep it if another library records in the background. With Expo, list it under `android.permissions` to keep it.

Call `stopRecording()` when the app leaves the foreground: Android may otherwise keep the recording open but deliver only silence.

## Performance

**Speed.** Time from the end of speech to the final text, live in the example app on a 3-minute English recording (16 LibriSpeech utterances):

| iPhone 13 Pro | vivo V2231 (Dimensity 7200, 2023) | Redmi Note 5 Pro (Snapdragon 636, 2018) |
|---|---|---|
| no wait to speak of | 0.5 s at most | 0.9 s (3.3 s at most) |

About 9% of the words were wrong on each phone.

**Accuracy.** Words wrong on 200 test sentences per language (FLEURS, read speech), next to 8-bit versions of OpenAI's Whisper, run on a computer:

| Language | TinyASR (32 MB) | Whisper small (264 MB) | Whisper base (82 MB) |
|---|---|---|---|
| English | 9.7% | **6.3%** | 9.9% |
| Spanish | 4.9% | 6.1% | 10.9% |
| German | **7.8%** | 10.2% | 19.9% |
| French | **9.3%** | 14.1% | 26.9% |
| Arabic | **4.6%** | 27.7% | 47.1% |
| Urdu | **13.8%** | 39.3% | 54.1% |
| Hindi | **12.1%** | 67.8% | 103.5% |

The Spanish difference is too small to call. A figure above 100% means the model added words that weren't spoken, so it made more mistakes than there were words.

English is where Whisper is strongest: on clean read sentences Whisper small made fewer mistakes. On harder English (meetings, accented speech and phone calls, 440 recordings), TinyASR and Whisper's English-only base model came out about level, with neither clearly ahead.

Real conversations are harder than read sentences for every recognizer: about a third of the words in English meetings were wrong, and 27% on noisy Hindi phone calls.

**More languages.** The other models, on 50 test sentences per language (FLEURS, read speech), run on a computer. The samples are small, so read these as a guide to which languages work well, not as exact figures:

| Language | Words wrong | Language | Words wrong | Language | Words wrong |
|---|---|---|---|---|---|
| Italian | 5.0% | Czech | 9.3% | Hungarian | 13.7% |
| Indonesian | 5.3% | Finnish | 9.4% | Georgian | 14.0% |
| Slovak | 5.8% | Azerbaijani | 9.6% | Swedish | 14.5% |
| Vietnamese | 5.8% | Uzbek | 10.0% | Korean | 15.9% |
| Macedonian | 5.9% | Icelandic | 10.6% | Punjabi | 16.2% |
| Latvian | 6.2% | Kazakh | 10.8% | Danish | 16.7% |
| Portuguese | 6.2% | Lithuanian | 10.8% | Kannada | 17.2% |
| Bosnian | 6.3% | Romanian | 11.1% | Afrikaans | 17.3% |
| Armenian | 6.8% | Kyrgyz | 11.3% | Telugu | 18.6% |
| Ukrainian | 6.8% | Tajik | 11.7% | Malayalam | 18.7% |
| Serbian | 7.0% | Estonian | 12.0% | Amharic | 18.8% |
| Russian | 7.6% | Greek | 12.0% | Gujarati | 19.4% |
| Bulgarian | 7.8% | Slovenian | 12.0% | Marathi | 20.0% |
| Turkish | 8.1% | Belarusian | 12.2% | Assamese | 20.8% |
| Croatian | 8.2% | Mongolian | 13.0% | Hebrew | 22.6% |
| Persian | 8.3% | Dutch | 13.1% | Odia | 24.7% |
| Malay | 8.4% | Bengali | 13.2% | Tamil | 26.3% |
| Polish | 8.6% | Norwegian | 13.4% | Sorani Kurdish | 31.4% |

Languages written without spaces between words, counted in characters:

| Language | Characters wrong |
|---|---|
| Burmese | 6.5% |
| Japanese | 7.3% |
| Khmer | 7.6% |
| Cantonese | 9.8% |
| Chinese | 10.2% |
| Thai | 12.3% |
| Lao | 12.9% |

Uzbek is written with `ş`, `ç` and `ö` where the standard Latin spelling uses `sh`, `ch` and `oʻ`; its figure is after mapping those letters. Sinhala, Kurmanji Kurdish, Albanian, Turkmen, Tatar and Bashkir aren't in this test set and weren't measured.

**Long sessions.** One hour with the real microphone. The Android screens were off throughout; the iPhone was locked after the first 15 minutes:

- **Android** (vivo and Redmi): about 0.1 s of audio lost in the whole hour, and the app was never stopped.
- **iPhone**: a timer and phone calls interrupted it three times, and recording came back within a second each time. The audio during an interruption is lost.

## Known limits

- **Bluetooth microphones aren't used.** On iOS the library keeps recording from the phone's own microphone when a headset or a car connects: a car's microphone delivers phone-call quality, which gave no usable text. Tested by connecting and disconnecting a car's Bluetooth during a recording on an iPhone 13 Pro. Wired headphones and Android headsets haven't been tested yet.
- **Misheard fragments:** a short or unclear fragment can come out as unrelated words, occasionally a rude one. Apps that show transcripts to other people may want their own filter.
- **Very long Android recordings:** the wake lock is released after 4 hours as a safety limit, so with the screen off Android may then put the phone to sleep.
- **Android 9 and older** don't report when another app or a call takes the microphone, so `addRecordingStateListener` stays silent there.

## Troubleshooting

**iOS build fails with `call to consteval function 'fmt::basic_format_string...'`.** React Native 0.78's bundled `fmt` doesn't compile with Xcode 16.3 and newer. This affects any React Native 0.78 app, not only this library. Build that one pod as C++17 by adding to the `post_install` block in `ios/Podfile`, then run `pod install` again:

```ruby
installer.pods_project.targets.each do |target|
  next unless target.name == 'fmt'
  target.build_configurations.each do |config|
    config.build_settings['CLANG_CXX_LANGUAGE_STANDARD'] = 'c++17'
  end
end
```

**iOS app crashes at launch with `_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`.** Apps built with the iOS 27 SDK must use the scene lifecycle, and older React Native templates (such as 0.78's) don't. Add a `SceneDelegate` and a `UIApplicationSceneManifest` entry in `Info.plist`; the example app's [`AppDelegate.swift`](example/ios/TinyAsrExample/AppDelegate.swift) and [`Info.plist`](example/ios/TinyAsrExample/Info.plist) show the change.

**Transcripts show as `<N chars>` in the logs.** The library keeps users' speech out of the system log. To see the text while debugging: on Android run `adb shell setprop log.tag.TinyAsrRn DEBUG` (and `INFO` to turn it off again); on iOS it is shown in Debug builds.

**Final text arrives late on an older Android phone.** With the screen off, some manufacturers (for example Xiaomi's MIUI) limit background apps to two slow cores, so keep the screen on for the fastest results.

## Testing your app with Jest

Jest runs without native code, so the library can't load there. It comes with a mock:

```js
// jest.setup.js, or at the top of a test file
jest.mock('tinyasr.rn', () => require('tinyasr.rn/mock'));
```

Every function is a `jest.fn()` that succeeds with a small fixed result, and `MODELS` and `modelForLanguage()` answer as the library does. In a test you can check a call, change a result, or send the events of a recording:

```js
import * as TinyAsr from 'tinyasr.rn';

test('shows what was said', async () => {
  const onTranscript = jest.fn();
  TinyAsr.addTranscriptListener(onTranscript);
  await TinyAsr.startRecording();

  // only in the mock: also emitError() and emitRecordingState()
  TinyAsr.emitTranscript({ id: 1, text: 'Hello', isFinal: true, audioMs: 600, latencyMs: 40, language: 'en', words: [] });
  expect(onTranscript).toHaveBeenCalledWith(expect.objectContaining({ text: 'Hello' }));

  TinyAsr.transcribeFile.mockResolvedValueOnce({ text: 'From a file', segments: [], language: 'en', audioMs: 1000, elapsedMs: 50 });
});
```

## For AI coding assistants

[llms.txt](llms.txt) is a short summary of what the library does, its API, the models and the common mistakes, written for assistants such as Claude, ChatGPT and Cursor. It is also in the npm package.

## Contributing

```sh
git clone https://github.com/israr002/tinyasr.rn.git
cd tinyasr.rn && yarn
# Builds TinyASR for both platforms (needs Rust: brew install rustup, and an Android NDK)
yarn build:tinyasr
yarn example android
cd example/ios && bundle install && bundle exec pod install && cd ../..
yarn example ios
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. Bundled and downloaded components (notices to include in your app: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)):

- [TinyASR](https://github.com/dkaraush/tinyasr), its language detector and its [models](https://huggingface.co/TelegramMessenger/TinyASR): Apache-2.0
- [Silero VAD](https://github.com/snakers4/silero-vad) (`silero_vad.onnx`): MIT
