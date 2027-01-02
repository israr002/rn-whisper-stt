# Changelog

## 0.3.0

- `useModel()` and `useTranscription()`: React hooks that download and load a model, and give a component the live text, the partial, and `start()` / `stop()`.
- `toSRT()` and `toVTT()`: subtitles from a file result or from the final events of a recording. A long sentence is split into parts of about the same length, after a comma or a full stop where one is near the middle.
- Transcript events have `words`: each word of the text with its start and end time in the recording, as file results already had. On a 3-minute test recording the times agreed with `transcribeFile()` on the same audio to within 16 ms for half the words and 0.2 s for all.
- `tinyasr.rn/mock` has the hooks and the subtitle functions too.
- Example app: "The same with hooks" opens the dictation screen written with the two hooks, with its text as subtitles.

## 0.2.2

- TinyASR updated to its version of 1 January 2027 (`82df8aa`). Its fixes that reach this library: the first word of a sentence could be lost where a file's audio was handed over in pieces; a sentence could come back with most of its text missing; and in languages written without spaces a phrase could be lost after a cut. The model files are the same, so nothing needs downloading again.
- Checked on the same test sentences with the old and the new version (200 each in nine languages, 50 each in six more): the share of wrong words is the same or slightly lower in most languages (English 9.4% to 9.3%, Hindi 12.0% to 11.8%, Bengali 15.1% to 14.2%, Russian 7.1% to 6.2%, Thai 11.3% to 7.0% of characters), French, Chinese and Japanese are 0.1 to 0.4 points higher, and Tamil is higher only because three recordings that repeat their sentence are now written out in full.
- Unit tests for the JavaScript side (121, run with `yarn test` and on every pull request). Nothing changes in the package.

## 0.2.1

- Android: M4A, MP3 and other compressed files are decoded ahead on a thread of their own, while the text is worked out, instead of one frame at a time in between. On a Redmi Note 5 Pro an M4A file now takes as long as a WAV (3 minutes: 34 s before, 29 s now; one hour: about 18 min before, about 14 min now). On a vivo V2231 the phone's AAC decoder is the limit: a 3-minute file takes as long as before, and one hour went from about 8.5 min to about 7 min.
- Audio files are given to TinyASR in the same two-second steps on both platforms, so a file's text no longer depends on how the phone's decoder delivers it. On Android a few words of a long file can differ from 0.2.0.
- `tinyasr.rn/mock`: a mock for testing an app with Jest, where the native code isn't there. See "Testing your app with Jest" in the README.
- `llms.txt`: a short summary of the library for AI coding assistants, in the repository and the npm package.

## 0.2.0

- 34 more TinyASR models can be downloaded by name, such as `en-ru-uk`, `zh`, `ja`, `ko`, `tr-az` and `pl-cs-sk`: over 60 more languages. The README lists them with their results on test sentences.
- `transcribeFile(path, options?, onProgress?)`: transcribes an audio file (WAV, M4A, MP3 and what else the platform decodes) without playing it, with a start and end time for each sentence and each word. `cancelTranscribeFile()` stops it.
- New error codes `E_FILE` (the file can't be read as audio) and `E_BUSY` (a file is being transcribed).
- `init({ language: 'hi' })` and `downloadModel({ language: 'hi' })` pick the model for a language, and `{ languages: ['en', 'ru'] }` the model that has several. What `init()` is given becomes the default for recordings and files. `modelForLanguage()` returns the model's name.
- Short language codes are accepted everywhere: `'zh'` for `zh-Hans`, `'no'` for `no-Bokmål`.
- `init({ model, language })` rejects with `E_MODEL` when the model doesn't have the language, instead of failing later at `startRecording()`.
- Transcript events report a language code as the model spells it (`zh-Hans`, not `zh-hans`).
- `startRecording()` without a language uses the first language `MODELS` lists for the model. Nothing changes for the four models of 0.1.0.
- Fixed on Android: `startRecording()` called the moment `init()` resolved was, rarely, rejected with "The model is still loading".
- Fixed: without the native module, `getModelPath()`, `deleteModel()`, `cancelDownload()`, `release()`, `stopRecording()` and `requestMicrophonePermission()` threw `E_UNSUPPORTED` directly. They now reject with it, like the other calls, so `.catch()` handles it.
- Example app: a "Transcribe an audio file" button that opens the phone's file chooser.

## 0.1.1

- README: a short clip of the example app transcribing live speech, and a note on error rates above 100%. No code changes.

## 0.1.0

First release.

- Live, on-device speech-to-text for React Native on iOS and Android, powered by [TinyASR](https://github.com/dkaraush/tinyasr).
- Models for English and Spanish (`en-es`, the default), French and German (`fr-de`), Arabic (`ar`), and Hindi and Urdu (`hi-ur`), downloaded on demand with resume, cancel and checksum verification.
- Partial text while people speak and final text at each pause.
- Language detection for each sentence among a model's languages (`language: 'auto'`).
- `prompt` for names and terms the recognizer should prefer.
- Recording continues in the background and with the screen locked, and resumes after a phone call or another interruption.
- Expo config plugin. `backgroundAudio: false` leaves out the iOS background mode and the Android recording service.
- Requires the React Native New Architecture.
