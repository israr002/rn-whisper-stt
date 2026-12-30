# Third-party notices

react-native-whisper-stt is MIT licensed (see LICENSE). The npm package also contains the components
below, and apps built with it include them. Keep these notices in your app's licence screen.

| Component | Where | Licence |
| --- | --- | --- |
| [whisper.cpp / ggml](https://github.com/ggml-org/whisper.cpp) | Android and iOS | MIT, `cpp/whisper.cpp/LICENSE` |
| [TinyASR](https://github.com/dkaraush/tinyasr) | Android and iOS | Apache-2.0, `cpp/tinyasr/LICENSE` |
| [Rust standard library](https://github.com/rust-lang/rust) | Inside the TinyASR libraries | MIT or Apache-2.0 |
| [Silero VAD](https://github.com/snakers4/silero-vad) (`silero_vad.onnx`) | Android and iOS | MIT, below |

Not in the package, but part of your app or downloaded by it:

- [ONNX Runtime](https://github.com/microsoft/onnxruntime) (Android, added by Gradle): MIT
- [OpenAI Whisper](https://github.com/openai/whisper) models: MIT
- [TinyASR models](https://huggingface.co/TelegramMessenger/TinyASR): Apache-2.0

## Silero VAD

MIT License

Copyright (c) 2020-present Silero Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
