# tinyasr.rn example

A small app that records from the microphone and shows the live transcript. It uses the library from this repository, not the npm package.

From the repository root:

```sh
yarn
# Builds TinyASR for both platforms (needs Rust: brew install rustup, and an Android NDK)
yarn build:tinyasr

yarn example android

cd example/ios && bundle install && bundle exec pod install && cd ../..
yarn example ios
```

The app downloads the model on first launch, so it needs a connection once.

[`src/Bench.tsx`](src/Bench.tsx) is a test mode used to measure the library on real phones: it streams a WAV file or the microphone through the live pipeline and reports timings. It starts from the iOS launch arguments or an Android deep link, described at the top of [`index.js`](index.js).
