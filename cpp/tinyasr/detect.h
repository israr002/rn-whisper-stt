// The spoken language of one utterance, with tinylid (part of TinyASR). Shared by both platforms.
#pragma once

#include <algorithm>
#include <cstddef>
#include <string>

#include "tinylid.h"

namespace tinyasr_language {

// The first 10 s are plenty to tell languages apart, and keep the cost bounded
constexpr size_t kMaxSamples = 10 * 16000;

// `candidates`: comma-separated codes. Empty when none was found. No tinylid_set_vad: our utterances
// are already cut to speech, and on 3 s clips its filter made more mistakes than it prevented.
inline std::string Detect(const TinylidModel *model, const float *samples, size_t count,
                          const char *candidates, float *probability) {
  char code[32] = "";
  *probability = 0;
  if (tinylid_detect(model, samples, std::min(count, kMaxSamples), candidates, code, sizeof(code), probability) != 1) {
    return "";
  }
  return code;
}

} // namespace tinyasr_language
