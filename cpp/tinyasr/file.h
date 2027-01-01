// A whole recording through TinyASR's file API, fed in chunks as it is decoded. Shared by
// android/src/main/cpp/tinyasrrn.cpp and ios/TAREngine.mm, so both platforms follow the same rules.
#pragma once

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "tinyasr.h"
#include "tinylid.h"
#include "transcribe.h"

namespace tinyasr_recording {

constexpr int kSampleRate = 16000;
// Audio handed to TinyASR at a time: small enough that cancelling and progress are prompt
constexpr size_t kPushSamples = 2 * kSampleRate;
// With "auto": how much of the start is kept to tell the language from (tinylid hears 30 s at most)
constexpr size_t kHeadSamples = 30 * kSampleRate;

// One word (in languages written without spaces, often one character) and when it is spoken, in seconds
struct Word {
  std::string text;
  double start = 0;
  double end = 0;
};

// One piece of text (a sentence, or a part of a long one) with its place in the recording, in seconds
struct Segment {
  std::string text;
  double start = 0;
  double end = 0;
  std::vector<Word> words;
};

namespace detail {

// A plain decimal number after `key` in `text`, or 0. Not strtod: that follows the locale
inline double Number(const std::string &text, const char *key) {
  const size_t at = text.find(key);
  if (at == std::string::npos) return 0;
  const char *p = text.c_str() + at + std::strlen(key);
  double value = 0;
  while (std::isdigit((unsigned char)*p)) value = value * 10 + (*p++ - '0');
  if (*p == '.') {
    double place = 0.1;
    for (p++; std::isdigit((unsigned char)*p); p++, place /= 10) value += (*p - '0') * place;
  }
  return value;
}

} // namespace detail

// One result of tinyasr_file_next: [{"text":"Hello,","start":0.52,"end":0.9}, ...], where a word with
// "join":true is written without a space before it. TinyASR escapes only quotes, backslashes and
// control characters. False when it has no text.
inline bool ParsePiece(const char *json, Segment *out) {
  static const char kKey[] = "\"text\":\"";
  out->text.clear();
  out->words.clear();
  bool any = false;
  for (const char *p = json; (p = std::strstr(p, kKey)) != nullptr;) {
    p += sizeof(kKey) - 1;
    std::string word;
    while (*p && *p != '"') {
      if (*p != '\\') {
        word += *p++;
      } else if (p[1] == 'u') { // \u00XX: a control character, never part of a word
        word += ' ';
        p += 2;
        for (int i = 0; i < 4 && std::isxdigit((unsigned char)*p); i++) p++;
      } else if (p[1]) {
        word += p[1] == '"' || p[1] == '\\' || p[1] == '/' ? p[1] : ' ';
        p += 2;
      } else {
        p++;
      }
    }
    // The rest of the word: ,"start":0.52,"end":0.9[,"join":true]}
    const char *close = std::strchr(p, '}');
    const std::string rest(p, close ? (size_t)(close - p) : std::strlen(p));
    p += rest.size();
    // Control characters became spaces: not kept around a word
    word.erase(0, word.find_first_not_of(' '));
    word.erase(word.find_last_not_of(' ') + 1);
    if (word.empty()) continue;
    const double start = detail::Number(rest, "\"start\":");
    if (!any) out->start = start;
    out->end = detail::Number(rest, "\"end\":");
    if (any && rest.find("\"join\":true") == std::string::npos) out->text += ' ';
    out->text += word;
    out->words.push_back({word, start, out->end});
    any = true;
  }
  return any;
}

// Mono audio of any sample rate to 16 kHz, a block at a time: a windowed-sinc low-pass filter, so
// what a 16 kHz signal can't hold is removed rather than folded into the speech band.
class Resampler {
 public:
  explicit Resampler(int inputRate) : rate_(inputRate) {
    // Of the lower of the two rates' half
    const double cutoff = std::min(1.0, (double)kSampleRate / inputRate) * kCutoff;
    step_ = cutoff * kPerZero;
    half_ = (size_t)std::ceil(kZeros / cutoff);
    table_.assign((size_t)kZeros * kPerZero + 2, 0.0f);
    const double pi = 3.14159265358979323846;
    for (size_t i = 0; i < (size_t)kZeros * kPerZero; i++) {
      const double u = (double)i / kPerZero; // in zero crossings of the sinc
      const double sinc = i == 0 ? 1.0 : std::sin(pi * u) / (pi * u);
      const double window = 0.42 + 0.5 * std::cos(pi * u / kZeros) + 0.08 * std::cos(2 * pi * u / kZeros); // Blackman
      table_[i] = (float)(cutoff * sinc * window);
    }
    buffer_.assign(half_, 0.0f); // silence before the start
  }

  int inputRate() const { return rate_; }

  // Appends to `out` the 16 kHz samples that `count` more input samples make possible
  void Process(const float *samples, size_t count, std::vector<float> *out) {
    if (rate_ == kSampleRate) {
      out->insert(out->end(), samples, samples + count);
      return;
    }
    buffer_.insert(buffer_.end(), samples, samples + count);
    Emit(out);
  }

  // The last samples, at the end of the audio
  void Flush(std::vector<float> *out) {
    if (rate_ == kSampleRate) return;
    buffer_.insert(buffer_.end(), half_, 0.0f);
    Emit(out);
  }

 private:
  static constexpr int kZeros = 10;      // zero crossings of the sinc on each side
  static constexpr int kPerZero = 256;   // table entries per zero crossing
  static constexpr double kCutoff = 0.92; // leaves room for the filter's slope

  void Emit(std::vector<float> *out) {
    for (;;) {
      // Output sample next_ lies at input sample next_ * rate_ / 16000: whole numbers, so an hour
      // of audio drifts by nothing. buffer_[half_] is input sample first_
      const uint64_t position = next_ * (uint64_t)rate_;
      const size_t centre = (size_t)(position / kSampleRate - first_) + half_;
      if (centre + half_ >= buffer_.size()) break;
      const double fraction = (double)(position % kSampleRate) / kSampleRate;
      const float *in = buffer_.data() + centre;
      double sum = 0;
      for (ptrdiff_t k = 1 - (ptrdiff_t)half_; k <= (ptrdiff_t)half_; k++) {
        const double at = std::fabs((double)k - fraction) * step_;
        const size_t i = (size_t)at;
        if (i + 1 >= table_.size()) continue;
        sum += in[k] * (table_[i] + (table_[i + 1] - table_[i]) * (float)(at - (double)i));
      }
      out->push_back((float)sum);
      next_++;
    }
    // Input that no later output reads
    const uint64_t whole = next_ * (uint64_t)rate_ / kSampleRate;
    const size_t drop = (size_t)std::min<uint64_t>(whole - first_, buffer_.size());
    buffer_.erase(buffer_.begin(), buffer_.begin() + (ptrdiff_t)drop);
    first_ += drop;
  }

  int rate_;
  double step_ = 0;
  size_t half_ = 0; // input samples read on each side of an output sample
  std::vector<float> table_;
  std::vector<float> buffer_;
  uint64_t first_ = 0; // input sample at buffer_[half_]
  uint64_t next_ = 0;  // output samples written
};

// Interleaved little-endian PCM as Android's decoders give it, to mono in [-1, 1]: the mean of the
// channels. `encoding`: an AudioFormat.ENCODING_PCM_* value. False for one that isn't handled.
inline bool PcmToMono(const uint8_t *bytes, size_t length, int channels, int encoding, std::vector<float> *out) {
  size_t width;
  switch (encoding) {
    case 2: width = 2; break;  // 16 bit
    case 3: width = 1; break;  // 8 bit, unsigned
    case 4: width = 4; break;  // float
    case 21: width = 3; break; // 24 bit, packed
    case 22: width = 4; break; // 32 bit
    default: return false;
  }
  if (channels < 1) return false;
  const size_t frames = length / (width * (size_t)channels);
  out->reserve(out->size() + frames);
  const uint8_t *p = bytes;
  for (size_t f = 0; f < frames; f++) {
    float sum = 0;
    for (int c = 0; c < channels; c++, p += width) {
      switch (encoding) {
        case 2: sum += (float)(int16_t)(p[0] | p[1] << 8) / 32768.0f; break;
        case 3: sum += ((float)p[0] - 128.0f) / 128.0f; break;
        case 4: {
          float value;
          std::memcpy(&value, p, sizeof(value));
          sum += value;
          break;
        }
        case 21: sum += (float)((int32_t)((uint32_t)p[0] << 8 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 24) >> 8) / 8388608.0f; break;
        default: sum += (float)(int32_t)((uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24) / 2147483648.0f; break;
      }
    }
    out->push_back(sum / (float)channels);
  }
  return true;
}

// Where the sound begins: the first 100 ms at least a tenth as loud as the loudest 100 ms, less
// 200 ms. Recordings often start with silence, which the language detector would hear as nothing.
inline size_t SoundStart(const float *samples, size_t count) {
  const size_t window = kSampleRate / 10;
  std::vector<float> level;
  for (size_t at = 0; at + window <= count; at += window) {
    double sum = 0;
    for (size_t i = at; i < at + window; i++) sum += (double)samples[i] * samples[i];
    level.push_back((float)std::sqrt(sum / window));
  }
  if (level.empty()) return 0;
  const float loudest = *std::max_element(level.begin(), level.end());
  if (loudest < 1e-4f) return 0;
  size_t first = 0;
  while (level[first] < loudest / 10) first++;
  return first > 2 ? (first - 2) * window : 0;
}

// The language spoken at the start of a recording (16 kHz mono), among `candidates` (comma-separated
// codes). Empty when none was found.
inline std::string DetectLanguage(const TinylidModel *model, const float *samples, size_t count,
                                  const char *candidates, float *probability) {
  const size_t from = SoundStart(samples, count);
  char code[32] = "";
  *probability = 0;
  if (tinylid_detect(model, samples + from, std::min(count - from, kHeadSamples), candidates, code, sizeof(code),
                     probability) != 1) {
    return "";
  }
  return code;
}

// One recording. TinyASR finds the speech and cuts the sentences itself, and keeps only a few
// seconds of audio, so the length of the recording costs no memory.
class Job {
 public:
  Job() = default;
  Job(const Job &) = delete;
  Job &operator=(const Job &) = delete;
  ~Job() { tinyasr_file_free(file_); } // accepts NULL

  // `language`: one code of the model. `hint`: names and terms to prefer, or empty. False on an
  // error, with the reason in `error`.
  bool Start(const tinyasr_models *models, const char *language, const std::string &hint, std::string *error) {
    char reason[256] = "";
    tinyasr_file_free(file_);
    carry_.clear();
    file_ = tinyasr_file_new(models, language, 0, reason, sizeof(reason));
    if (!file_) {
      *error = reason[0] ? reason : "No model loaded";
      return false;
    }
    if (!hint.empty()) tinyasr_file_set_context(file_, hint.c_str(), nullptr, nullptr, 0);
    return true;
  }

  bool started() const { return file_ != nullptr; }

  // 16 kHz mono samples given so far
  uint64_t pushed() const { return pushed_; }

  // More audio (16 kHz mono in [-1, 1]). Appends to `out` the pieces that are now complete
  void Push(const float *samples, size_t count, std::vector<Segment> *out) {
    pushed_ += count;
    // TinyASR's text depends a little on where the audio is cut. It always gets the same cuts,
    // kPushSamples at a time, however large the blocks are that a platform's decoder delivers.
    carry_.insert(carry_.end(), samples, samples + count);
    size_t from = 0;
    for (; carry_.size() - from >= kPushSamples; from += kPushSamples) {
      tinyasr_file_push(file_, carry_.data() + from, kPushSamples);
    }
    carry_.erase(carry_.begin(), carry_.begin() + from);
    Drain(out);
  }

  // The end of the audio: appends the remaining pieces
  void Finish(std::vector<Segment> *out) {
    const size_t before = out->size();
    if (!carry_.empty()) tinyasr_file_push(file_, carry_.data(), carry_.size());
    carry_.clear();
    tinyasr_file_finish(file_);
    Drain(out);
    // TinyASR ends a recording that stops in the middle of a sentence with "..."
    if (out->size() > before) {
      Segment &last = out->back();
      tinyasr_utterance::TrimEnd(&last.text);
      if (!last.words.empty()) {
        tinyasr_utterance::TrimEnd(&last.words.back().text);
        if (last.words.back().text.empty()) last.words.pop_back();
      }
      if (last.text.empty()) out->pop_back();
    }
  }

 private:
  void Drain(std::vector<Segment> *out) {
    while (const char *json = tinyasr_file_next(file_)) {
      Segment segment;
      if (!ParsePiece(json, &segment)) continue;
      // A piece without a letter or digit (a lone "." for noise) says nothing. Bytes of 0x80 and up
      // are letters of other scripts
      const std::string &text = segment.text;
      if (std::none_of(text.begin(), text.end(), [](unsigned char c) { return c >= 0x80 || std::isalnum(c); })) continue;
      out->push_back(std::move(segment));
    }
  }

  tinyasr_file *file_ = nullptr;
  uint64_t pushed_ = 0;
  std::vector<float> carry_; // less than kPushSamples, waiting for the rest of its cut
};

} // namespace tinyasr_recording
