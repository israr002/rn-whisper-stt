# Changelog

## Unreleased

- 34 more TinyASR models can be downloaded by name, such as `en-ru-uk`, `zh`, `ja`, `ko`, `tr-az` and `pl-cs-sk`: over 60 more languages. The README lists them with their results on test sentences.
- Transcript events report a language code as the model spells it (`zh-Hans`, not `zh-hans`).
- `startRecording()` without a language uses the first language `MODELS` lists for the model. Nothing changes for the four models of 0.1.0.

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
