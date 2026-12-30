// Silero VAD, run by TinyASR (see vad.rs). A stream isn't thread-safe.
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct tinyasr_vad tinyasr_vad;

// `onnx`: the contents of silero_vad.onnx, which may be freed afterwards. NULL if it's invalid.
tinyasr_vad *tinyasr_vad_new(const uint8_t *onnx, size_t len);
// Speech probability of the next 512 samples (32 ms, 16 kHz); remembers the audio before them.
float tinyasr_vad_process(tinyasr_vad *vad, const float *samples);
void tinyasr_vad_reset(tinyasr_vad *vad);
void tinyasr_vad_free(tinyasr_vad *vad); // accepts NULL

#ifdef __cplusplus
}
#endif
