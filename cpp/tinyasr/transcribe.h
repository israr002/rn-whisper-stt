// One utterance through TinyASR. Shared by android/src/main/cpp/tinyasrrn.cpp and
// ios/TAREngine.mm, so both platforms follow the same rules.
#pragma once

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstddef>
#include <cstring>
#include <string>
#include <vector>

#include "tinyasr.h"

namespace tinyasr_utterance {

// Quiet speech often comes back empty: raise it so the 95th percentile of the level reaches
// kTargetLevel, without letting the peak pass kMaxPeak. Never turns audio down.
constexpr float kMaxPeak = 0.9f;
constexpr float kTargetLevel = 0.15f;

inline float Gain(const float *samples, size_t count) {
  if (count == 0) return 1.0f;
  std::vector<float> level(count);
  for (size_t i = 0; i < count; i++) level[i] = std::fabs(samples[i]);
  const float peak = *std::max_element(level.begin(), level.end());
  const size_t p95 = count * 95 / 100;
  std::nth_element(level.begin(), level.begin() + p95, level.end());
  return std::max(1.0f, std::min(kMaxPeak / std::max(peak, 1e-5f), kTargetLevel / std::max(level[p95], 1e-5f)));
}

// A word and when it is spoken, in seconds from the start of the audio it was found in
struct Word {
  std::string text;
  double start = 0;
  double end = 0;
};

namespace detail {

// The number after `key` in `json`, or 0
inline double Number(const char *json, const char *limit, const char *key) {
  const char *p = std::strstr(json, key);
  if (!p || p >= limit) return 0;
  p += std::strlen(key);
  double value = 0;
  for (; std::isdigit((unsigned char)*p); p++) value = value * 10 + (*p - '0');
  if (*p == '.') {
    double place = 0.1;
    for (p++; std::isdigit((unsigned char)*p); p++, place /= 10) value += (*p - '0') * place;
  }
  return value;
}

} // namespace detail

// Appends the words of a [{"text":"...","start":..,"end":..}, ...] array to `out`, separated by
// spaces, and to `words` (unless null) with their times. A word with "join":true follows the one
// before without a space (Chinese characters, Khmer syllables). TinyASR escapes only quotes,
// backslashes and control characters.
inline void AppendWords(const char *json, std::string *out, std::vector<Word> *words) {
  static const char kKey[] = "\"text\":\"";
  for (const char *p = json; (p = std::strstr(p, kKey)) != nullptr;) {
    p += sizeof(kKey) - 1;
    std::string text;
    while (*p && *p != '"') {
      if (*p != '\\') {
        text += *p++;
      } else if (p[1] == 'u') { // \u00XX: a control character, never part of a word
        text += ' ';
        p += 2;
        for (int i = 0; i < 4 && std::isxdigit((unsigned char)*p); i++) p++;
      } else if (p[1]) {
        text += p[1] == '"' || p[1] == '\\' || p[1] == '/' ? p[1] : ' ';
        p += 2;
      } else {
        p++;
      }
    }
    if (text.empty()) continue;
    // The rest of the word's object holds only numbers and this flag
    const char *end = std::strchr(p, '}');
    const char *limit = end ? end : p + std::strlen(p);
    const char *flag = std::strstr(p, "\"join\":true");
    const bool join = flag && flag < limit;
    if (!out->empty() && !join) *out += ' ';
    *out += text;
    if (words) {
      // Control characters became spaces: not kept around a word
      text.erase(0, text.find_first_not_of(' '));
      text.erase(text.find_last_not_of(' ') + 1);
      if (!text.empty()) {
        words->push_back({text, detail::Number(p, limit, "\"start\":"), detail::Number(p, limit, "\"end\":")});
      }
    }
  }
}

// TinyASR ends text it considers unfinished with "...": noise in a live transcript, and wrong in a
// final one, where the pause already ended the utterance.
inline void TrimEnd(std::string *text) {
  auto endsWith = [&](const char *s) {
    const size_t n = std::strlen(s);
    return text->size() >= n && text->compare(text->size() - n, n, s) == 0;
  };
  auto trimSpace = [&] {
    while (!text->empty() && (text->back() == ' ' || text->back() == '\n')) text->pop_back();
  };
  trimSpace();
  if (endsWith("...")) {
    text->erase(text->size() - 3);
  } else if (endsWith("\xE2\x80\xA6")) { // U+2026
    text->erase(text->size() - 3);
  }
  trimSpace();
}

// `hint`: names and terms to prefer, or empty. `beam`: 0 = the library's default (4), 1 = greedy (which
// ignores the hint). False on an error, with the reason in `error`.
inline bool Run(const tinyasr_models *models, const std::vector<float> &samples, const char *language,
                const std::string &hint, uint32_t beam, std::string *text, std::vector<Word> *words, std::string *error) {
  char reason[256] = "";
  tinyasr_file *file = tinyasr_file_new(models, language, beam, reason, sizeof(reason));
  if (!file) {
    *error = reason;
    return false;
  }
  text->clear();
  if (words) words->clear();
  // At its default strength (0): on 200 FLEURS clips it got 232 of 263 names right instead of 200, and
  // never wrote a name that wasn't said. At 4 it began to
  if (!hint.empty()) tinyasr_file_set_context(file, hint.c_str(), nullptr, nullptr, 0);
  tinyasr_file_push(file, samples.data(), samples.size());
  tinyasr_file_finish(file);
  while (const char *json = tinyasr_file_next(file)) AppendWords(json, text, words);
  tinyasr_file_free(file);
  TrimEnd(text);
  if (words && !words->empty()) {
    TrimEnd(&words->back().text);
    if (words->back().text.empty()) words->pop_back();
  }
  return true;
}

// 16 kHz mono PCM in [-1, 1]. `retryIfEmpty`: the default search sometimes picks "no text" for real
// speech, and a greedy pass finds about half of it. On noise that pass invents text instead, so only
// ask for it when the voice detector is sure there was speech. `retried` says whether it ran.
// `words`: null, or where to put the words with their times from the start of `samples`.
inline bool Transcribe(const tinyasr_models *models, const float *samples, size_t count, const char *language,
                       const std::string &hint, bool retryIfEmpty, std::string *text, std::vector<Word> *words, bool *retried,
                       std::string *error) {
  std::vector<float> audio(samples, samples + count);
  const float gain = Gain(samples, count);
  if (gain > 1.0f) {
    for (float &x : audio) x *= gain;
  }
  *retried = false;
  if (!Run(models, audio, language, hint, 0, text, words, error)) return false;
  if (!text->empty() || !retryIfEmpty) return true;
  *retried = true;
  return Run(models, audio, language, hint, 1, text, words, error);
}

} // namespace tinyasr_utterance
