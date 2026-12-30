# react-native-whisper-stt

Continuous, offline speech-to-text for React Native that doesn't stop after a pause or a minute, even with the screen locked. Powered by [whisper.cpp](https://github.com/ggml-org/whisper.cpp).

- **Live transcription**: text appears while people speak and is finalized at each pause
- **On-device and offline**: audio never leaves the phone
- **Built for long sessions**: keeps transcribing with the app in the background or the screen locked, on Android and iOS, and resumes by itself after a phone call ([tested for up to an hour](#long-sessions-tested))
- **Fast**: ~90–190 ms per utterance on an iPhone 13 Pro (Metal GPU), ~100–400 ms on a mid-range Android phone
- **iOS and Android**, React Native New Architecture (TurboModule)

## Demo

https://github.com/user-attachments/assets/134a7868-885d-4644-bd26-a916ac317769

## How it works

```
mic (16 kHz) → Silero VAD → utterances cut at pauses → whisper.cpp → partial / final text events
```

- **Voice activity detection** ([Silero VAD](https://github.com/snakers4/silero-vad)) splits speech at natural pauses, so Whisper always sees whole phrases. Accuracy is much better than with fixed 1-second chunks.
- **whisper.cpp with `audio_ctx`** runs the encoder only on the audio that exists instead of a padded 30 s window. That is the main source of the speed.
- **Partials** re-transcribe the in-progress utterance whenever the worker is idle. When the speaker pauses, the latest partial usually already covers everything, so the final arrives almost immediately.

## Coming from expo-speech-recognition?

[expo-speech-recognition](https://github.com/jamsch/expo-speech-recognition) uses the phone's built-in recognizer. It adds no model to download and is a good fit for short commands and dictation. This library runs its own model, which suits long or private recordings better:

| | expo-speech-recognition | react-native-whisper-stt |
|---|---|---|
| Recognizer | The system's (Apple, Google), so results vary by device | The same Whisper model on every phone |
| Continuous recognition | `continuous: true`; not on Android 12 and below | Always, on every supported Android version |
| Offline | Optional; depends on the device and language | Always, after one model download |
| Added download | None | 44 MB or more, see [Models](#models) |
| Expo | Config plugin, development build | Config plugin, development build |

The calls map closely:

| expo-speech-recognition | react-native-whisper-stt |
|---|---|
| `requestPermissionsAsync()` | `requestMicrophonePermission()` (no separate speech-recognition permission) |
| `start({ lang: 'en-US', interimResults: true, continuous: true })` | `downloadModel()` and `init()` once, then `startRecording({ language: 'en' })` |
| `result` event, `isFinal` | `addTranscriptListener(({ id, text, isFinal }) => ...)` |
| `error` event | `addErrorListener(...)` |
| `contextualStrings: ['Kubernetes']` | `prompt: 'Kubernetes'` |
| `stop()` | `stopRecording()`, which also returns the full transcript |

Languages are Whisper codes (`"en"`), not locales (`"en-US"`).

## Installation

```sh
npm install react-native-whisper-stt
# or
yarn add react-native-whisper-stt
```

It requires the React Native New Architecture (the default since 0.76) and does not work in Expo Go.

### Expo

It works in an Expo [development build](https://docs.expo.dev/develop/development-builds/introduction/), not in Expo Go. Add the config plugin to `app.json`:

```json
{
  "expo": {
    "plugins": ["react-native-whisper-stt"]
  }
}
```

Then rebuild the native app (`npx expo prebuild` and `npx expo run:ios` / `run:android`, or an EAS build). On iOS the plugin sets the microphone permission text and the `audio` background mode. Android needs no configuration. To change the defaults:

```json
["react-native-whisper-stt", {
  "microphonePermission": "Used to transcribe your notes.",
  "backgroundAudio": false
}]
```

`backgroundAudio: false` leaves out the iOS background mode, so iOS stops the microphone when the app leaves the foreground.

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

whisper.cpp ships prebuilt (with Metal) inside the package, so no extra build tools are needed. Minimum iOS 15.1.

### Android

Rebuild your app (`npx react-native run-android`). The library's manifest adds `RECORD_AUDIO`, `INTERNET` (model download), the microphone foreground-service permissions, `WAKE_LOCK` and `POST_NOTIFICATIONS`. On Android 13+, also request `POST_NOTIFICATIONS` so the "Transcribing" notification shows (recording works without it).

## Usage

```tsx
import {
  addTranscriptListener,
  downloadModel,
  init,
  requestMicrophonePermission,
  startRecording,
  stopRecording,
} from 'react-native-whisper-stt';

// 1. Download the model once (~44 MB, cached in app storage) and load it
await downloadModel('tinyasr-en-es', (e) => console.log(`${Math.round(e.progress * 100)}%`));
await init({ model: 'tinyasr-en-es' });

// 2. Listen for results
const sub = addTranscriptListener(({ id, text, isFinal }) => {
  // A partial (isFinal: false) is replaced by the final with the same id
  console.log(id, isFinal ? 'final' : 'partial', text);
});

// 3. Record (asks for microphone access the first time, on iOS and Android)
if (await requestMicrophonePermission()) {
  await startRecording();
}
// ...
const fullTranscript = await stopRecording();
sub.remove();
```

See [`example/src/App.tsx`](example/src/App.tsx) for a complete app.

## API

| Function | Description |
|---|---|
| `downloadModel(model?, onProgress?)` | Downloads a model once and resolves with its path. Does nothing if it's already downloaded. If the connection drops it retries and continues where it stopped; see [Models](#models). |
| `cancelDownload(model)` | Cancels a running download: `downloadModel()` rejects with `E_CANCELLED`, and the partial file is deleted. |
| `getModelPath(model?)` | Path of a downloaded model, or `null`. |
| `deleteModel(model)` | Deletes a downloaded model (and cancels a download of it in progress). |
| `init({ model?, modelPath? })` | Loads a registry model (default `tinyasr-en-es`) or your own ggml file. |
| `isInitialized()` | Whether a model is loaded. |
| `release()` | Frees the model. |
| `requestMicrophonePermission()` | Asks for microphone access if not decided yet; resolves with whether it's granted. |
| `startRecording(options?)` | Starts continuous transcription. Needs microphone permission. |
| `stopRecording()` | Stops, waits for the last utterance and resolves with the full transcript. |
| `isRecording()` | Whether a recording session is active. |
| `addTranscriptListener(cb)` | `{ id, text, isFinal, audioMs, latencyMs, language }` per partial/final. |
| `addErrorListener(cb)` | `{ code, message }` for errors during recording. |
| `addRecordingStateListener(cb)` | `{ state: 'interrupted' \| 'resumed' }`: the system took the microphone (a phone call, Siri, an alarm, another app) and later gave it back. Recording pauses and then resumes by itself, so no restart is needed. Android 10+ and iOS. |

### Recording options

| Option | Default | Description |
|---|---|---|
| `language` | `"en"` / `"auto"` | Spoken language as a Whisper code (`"de"`, `"hi"`, `"ja"`, ...) or `"auto"`. Default `"en"` with a `.en` model, `"auto"` with a multilingual one. See [Languages](#languages). |
| `languages` | all | With `"auto"`: the languages to choose from, e.g. `["en", "de"]`. |
| `prompt` | none | Vocabulary hint: names and terms you expect, e.g. `"Israr Khan, Zerodha, Kubernetes"`. See below. |
| `endSilenceMs` | `700` | Pause that ends an utterance. Lower gives faster finals but more fragmented sentences. |
| `livePartials` | `true` | Emit partial results while someone is speaking. |
| `partialIntervalMs` | `600` | Minimum time between partials. |
| `speechThreshold` / `silenceThreshold` | `0.45` / `0.3` | VAD sensitivity (speech start / end). |
| `preRollMs` | `800` | Audio kept from before speech onset, so soft starts aren't cut. |
| `minUtteranceMs` | `1000` | Shorter utterances are merged with the next one. |
| `maxUtteranceMs` | `20000` | Forced cut for very long monologues. |
| `foregroundService` | `true` | Android: keep transcribing in the background / screen off. (iOS: see [Background recording](#background-recording).) |
| `notificationTitle` / `notificationText` | `"Transcribing"` / `"Listening and transcribing on device"` | Android: text of the foreground-service notification. |
| `audioFile` | none | Transcribe a 16 kHz mono 16-bit WAV file instead of the microphone. It is fed in real time, as if spoken, so a 1-minute file takes a minute: meant for tests and demos. A relative path is resolved in the app's Documents folder (iOS) or external files folder (Android); absolute paths and `file://` URLs also work. No microphone permission is needed. |

### Vocabulary hint (`prompt`)

Whisper often misspells rare names, e.g. "Israr" as "Israel". Pass the words you expect and it will prefer them:

```ts
await startRecording({ prompt: 'Israr Khan, Zerodha, Kubernetes' });
```

Whisper treats the prompt as text that came just before the audio, so it nudges spelling without forcing it. Keep it short (a few names or terms, comma-separated): long prompts slow each run down and can make Whisper repeat prompt words.

### Languages

The `.en` models only know English. For other languages, download a multilingual model (`tiny`, `base` or `small`) and pass `language`:

```ts
await downloadModel('base');
await init({ model: 'base' });

await startRecording({ language: 'de' }); // known language: fastest and most accurate
await startRecording({ language: 'auto', languages: ['en', 'de'] }); // speakers switch between these
```

With `"auto"`, each utterance is detected separately, so a conversation can switch languages between sentences, and every transcript event says which language it was transcribed as (`language`). Detection is one extra encoder pass per utterance. On a second or two of speech it can confuse similar-sounding languages, so:

- Pass `languages` whenever you know which ones to expect. Detection then only chooses among those.
- When an utterance is too short to tell, the library reuses the last language it detected with confidence.

**Hindi needs `small`.** `tiny` and `base` write Hindi in Latin or Urdu script instead of Devanagari, and most of it is wrong; the library logs a warning if you ask for Hindi with them. On 15 FLEURS test sentences, `base` got about 100% of characters wrong, while `small` wrote everything in Devanagari with about 27% of characters wrong. With `small`, the library also blocks Urdu-script output for Hindi.

Measured on an iPhone 13 Pro (21 real-speech sentences, the language switching every sentence between German, Hindi, Spanish, French, Arabic, Chinese and English, `languages` set to those 7):

| Model | Language detected correctly | Characters wrong | Final text after speech ends (median) |
|---|---|---|---|
| `base` | 20 / 21 | Spanish 2%, German 4%, English 4%, Chinese 10%, French 11%, Arabic 13%, Hindi unusable | 0.8 s |
| `small` | 21 / 21 | German 1%, Spanish 2%, English 3%, French 6%, Arabic 9%, Chinese 12%, Hindi 37% | 1.2 s |

Three sentences per language, so these are rough figures. Android phones get the same accuracy at lower speed; see [Performance](#performance).

### Error codes

`E_UNSUPPORTED`, `E_NOT_INITIALIZED`, `E_MODEL`, `E_DOWNLOAD`, `E_CANCELLED`, `E_PERMISSION`, `E_ALREADY_RECORDING`, `E_RECORDING`. Promises reject with these as `error.code`.

## Models

| Model | Size | Notes |
|---|---|---|
| `tinyasr-en-es` (default) | 32 MB | TinyASR, for English or Spanish. About as accurate as `base.en` in English on our test recording. |
| `tiny.en` | 44 MB | Fastest. Good for most live transcription on Android, and the one to use on older phones. |
| `base.en` | 82 MB | Noticeably better with names and accents, and fewer repetition glitches. On iPhones (Metal) it runs about as fast as `tiny.en`; on Android CPUs ~1.5–2× slower. |
| `tiny` / `base` / `small` | 44 / 82 / 264 MB | Multilingual (99 languages), see [Languages](#languages). Slightly worse at English than the `.en` model of the same size. |

All are 8-bit (q8_0) ggml models from [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp). Models are downloaded at runtime when you call `downloadModel()` (nothing is downloaded automatically) and kept in app storage, excluded from iCloud backup. `onProgress` gets `{ bytesWritten, totalBytes, progress }` for a progress bar; the example app shows one with a cancel button.

If the connection drops (a timeout, Wi-Fi lost, airplane mode), the download retries and continues from the bytes it already has. After about 30 s without progress it gives up with `E_DOWNLOAD`, but keeps what it downloaded: calling `downloadModel()` again continues from there.

To use your own ggml file (another size, or one bundled with your app), pass `init({ modelPath })`.

## Background recording

### iOS

With `audio` in `UIBackgroundModes` (see [Installation](#ios)), recording continues with the app in the background or the screen locked. As on Android, start recording while the app is in the foreground.

iOS doesn't allow GPU work in the background. The library switches to a CPU copy of the model when the app leaves the foreground (loaded on first need, ~0.1 s) and back to Metal when it returns. Live partials pause in the background, since nobody can see them; final text keeps arriving.

### Android

With `foregroundService: true`, a microphone foreground service shows a "Transcribing" notification and holds a partial wake lock. Transcription then continues with the app in the background or the screen off. Recording must be **started while the app is in the foreground**, which is an Android requirement.

Some manufacturers (for example vivo) confine background apps to the slow CPU cores even with a foreground service. The library checks which cores it may use before each run and adapts its thread count, so background latency stays close to foreground.

### Long sessions, tested

With the real microphone and the screen off or locked the whole time:

| | iPhone 13 Pro | vivo V2231 (Android) |
|---|---|---|
| Length | 60 min | 50 min |
| Audio lost while recording | None beyond the interruptions below | 0.1 s, at the start |
| App suspended or killed by the system | Never | Never |

The iPhone session was interrupted 9 times by phone calls and a timer. Each time recording resumed by itself about 0.9 s after the interruption ended. Audio during an interruption is not recorded, because the system has the microphone. `addRecordingStateListener` reports both moments, on Android too, so you can show a "paused" state.

These two phones are the only ones tested this long so far. Other manufacturers may restrict background apps differently.

## Performance

Final text after the speaker stops, measured on three phones with the same recordings. The English test is 16 utterances from LibriSpeech (3 minutes); the 7-language test is 21 sentences (5 minutes) switching language every sentence, spoken back to back with no breaks, which is harder than a real conversation.

| | iPhone 13 Pro | vivo V2231 (Dimensity 7200, 2023) | Redmi Note 5 Pro (Snapdragon 636, 2018) |
|---|---|---|---|
| English, `tiny.en` | | | 2.4 s (max 4.6 s) |
| English, `base.en` | 0.4 s (max 0.8 s) | 0.9 s (max 4.1 s) | 4.0 s (max 7.4 s) |
| 7 languages, `tiny` | | | 4.3 s (max 9.0 s) |
| 7 languages, `base` | 0.8 s | | 5.6 s (max 18 s) |
| 7 languages, `small` | 1.2 s (max 2.6 s) | 3.9 s (max 9.5 s) | |

Medians unless marked. English accuracy was the same on every phone (10.5% of words wrong with `base.en`, and with `tiny.en` on the same set); only the speed differs. On the multilingual test, `small` got 10% of characters wrong on both the iPhone and the vivo.

### Compared with whisper.rn

[whisper.rn](https://github.com/mybigday/whisper.rn) also runs whisper.cpp in React Native. Both libraries transcribed the English recording above live on the vivo V2231, with the same `base.en` q8_0 model:

| | Words wrong | Final text after speech ends (median) | Slowest |
|---|---|---|---|
| react-native-whisper-stt, default settings | **10.5%** | **1.0 s** | **2.5 s** |
| whisper.rn 0.8.0-rc.4, tuned (`audioCtx: 'auto'` for finals) | 16.3% | 3.7 s | 8.7 s |
| whisper.rn 0.8.0-rc.4, settings of its example app | 11.1% | 19.5 s | 33.4 s |

One run each in December 2026, on one phone and one 3-minute recording. The phone was slightly warmer for the tuned whisper.rn run (31 °C against 27 °C) but never throttled. On an iPhone 13 Pro the two were level in an earlier comparison with whisper.rn 0.8.0-rc.3 (10.7% against 11.0% of words wrong, both about 0.4 s), so the difference is on Android CPUs. The benchmark screen is [`example/src/Bench.tsx`](example/src/Bench.tsx).

### Choosing a model

- **iPhones** (Metal GPU): `base.en` costs about the same as `tiny.en`; for other languages, `small` is fast enough for live use.
- **Mid-range Android** (like the vivo above): `tiny.en` or `base.en` for English. `small` works for other languages but the final text lags 3–4 s.
- **Older Android** (Snapdragon 6xx class, around 2018): `tiny.en` for English. For other languages `tiny` is the usable choice, and it falls behind on long stretches of speech without pauses.

On iOS, the first launch after installing compiles the Metal shaders (~10 s on an iPhone 13 Pro, cached by iOS afterwards). The library starts this as soon as the module loads, so it normally finishes while the model downloads. If the model is already on the device, the first `init()` waits for whatever is left of the compile.

On Android, arm64 apps contain two builds of whisper.cpp (about 1.9 MB more): one using the dot-product and fp16 instructions of newer CPUs (Cortex-A55/A75 and later), and a plain ARMv8.0 one for older chips such as the Snapdragon 625, 636 and 660. The library picks one at startup from the CPU's reported features.

On slow phones the library also skips work it can't afford. It measures each phone's speed, and when a retry after a repetition glitch would take more than 3 s it cuts the repeated text instead; Whisper's re-decoding of low-confidence text is skipped the same way. On the Redmi this kept one bad sentence from delaying the ones after it (its slowest pass went from 22 s to 10 s).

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

**iOS app crashes at launch with `_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`.** Apps built with the iOS 27 SDK must use the scene lifecycle, and older React Native templates (such as 0.78's) don't. Add a `SceneDelegate` and a `UIApplicationSceneManifest` entry in `Info.plist`; the example app's [`AppDelegate.swift`](example/ios/WhisperSttExample/AppDelegate.swift) and [`Info.plist`](example/ios/WhisperSttExample/Info.plist) show the change.

**Transcripts show as `<N chars>` in the logs.** The library keeps users' speech out of the system log. To see the text while debugging: on Android run `adb shell setprop log.tag.WhisperStt DEBUG` (and `INFO` to turn it off again); on iOS it is shown in Debug builds.

**Final text arrives late on an older Android phone.** Use `tiny.en` for English; see [Choosing a model](#choosing-a-model). With the screen off, some manufacturers (for example Xiaomi's MIUI) limit background apps to two slow cores, so keep the screen on for the fastest results.

## Contributing

whisper.cpp is a git submodule, so clone with submodules:

```sh
git clone --recursive https://github.com/israr002/rn-whisper-stt.git
# or, in an existing clone:
git submodule update --init
yarn
# Builds TinyASR for both platforms (needs Rust: brew install rustup, and an Android NDK)
yarn build:tinyasr
yarn example android
# iOS: builds whisper.cpp into ios/Frameworks/whisper.xcframework first (needs cmake: brew install cmake)
yarn build:ios-whisper
cd example/ios && bundle install && bundle exec pod install && cd ../..
yarn example ios
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. Bundled and downloaded components (notices to include in your app: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)):

- [whisper.cpp](https://github.com/ggml-org/whisper.cpp): MIT
- [TinyASR](https://github.com/dkaraush/tinyasr) and its [models](https://huggingface.co/TelegramMessenger/TinyASR): Apache-2.0
- [Silero VAD](https://github.com/snakers4/silero-vad) (`silero_vad.onnx`): MIT
- [OpenAI Whisper](https://github.com/openai/whisper) model weights: MIT
- [ONNX Runtime](https://github.com/microsoft/onnxruntime) (Android): MIT
