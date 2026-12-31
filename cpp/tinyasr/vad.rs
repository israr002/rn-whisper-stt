//! TinyASR's own Silero VAD, one 32 ms chunk at a time: its C API only offers it as part of a whole
//! transcription. scripts/build-tinyasr.sh compiles this together with an unmodified TinyASR.

use tinyasr::{Vad, VadState};

/// Samples per chunk (16 kHz)
const CHUNK: usize = 512;

pub struct Stream {
    vad: Vad,
    state: VadState,
}

/// `onnx`: the contents of silero_vad.onnx (v5 or v6), only read during this call. NULL if invalid.
///
/// # Safety
/// `onnx` is null or points to `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_new(onnx: *const u8, len: usize) -> *mut Stream {
    if onnx.is_null() {
        return std::ptr::null_mut();
    }
    match Vad::from_onnx(unsafe { std::slice::from_raw_parts(onnx, len) }) {
        Ok(vad) => Box::into_raw(Box::new(Stream { vad, state: VadState::new() })),
        Err(_) => std::ptr::null_mut(),
    }
}

/// Speech probability of the next chunk.
///
/// # Safety
/// `s` comes from tinyasr_vad_new; `samples` points to 512 floats.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_process(s: *mut Stream, samples: *const f32) -> f32 {
    let s = unsafe { &mut *s };
    s.vad.chunk(&mut s.state, unsafe { std::slice::from_raw_parts(samples, CHUNK) })
}

/// Forgets the audio so far.
///
/// # Safety
/// `s` comes from tinyasr_vad_new.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_reset(s: *mut Stream) {
    unsafe { (*s).state = VadState::new() };
}

/// # Safety
/// `s` is null or comes from tinyasr_vad_new, and isn't used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_free(s: *mut Stream) {
    if !s.is_null() {
        drop(unsafe { Box::from_raw(s) });
    }
}
