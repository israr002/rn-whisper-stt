#!/usr/bin/env bash
# Builds TinyASR (Rust, Apache-2.0, https://github.com/dkaraush/tinyasr):
#   android/tinyasr/<abi>/libtinyasr.so     arm64-v8a armeabi-v7a x86_64 x86
#   ios/Frameworks/tinyasr.xcframework      device + simulator (macOS only)
# The npm package ships them, so apps using this library don't need Rust; only its developers do.
#
# Usage: scripts/build-tinyasr.sh [--force] [android|ios]
#   TINYASR_SRC=<checkout>  use this copy of TinyASR at the pinned commit instead of downloading it
# Needs rustup (brew install rustup); for Android also an NDK (ANDROID_NDK_HOME, or the newest in the SDK).
set -euo pipefail

# The model files in src/index.tsx belong to this version: update them together, along with
# assets/tinylid.bin and the headers in cpp/tinyasr (this script checks those)
COMMIT=c2e03f26442ab2e4b9e14c3919a85eede2f86d84
REPO=https://github.com/dkaraush/tinyasr
RUST=1.101.0
IOS_MIN=15.1 # React Native's minimum
ANDROID_MIN=24 # as in android/build.gradle

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/ios/build-tinyasr"
XCFRAMEWORK="$ROOT/ios/Frameworks/tinyasr.xcframework"

FORCE=0
WANT="android ios"
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    android | ios) WANT=$arg ;;
    *) echo "Unknown argument: $arg" >&2; exit 1 ;;
  esac
done

ANDROID="arm64-v8a:aarch64-linux-android armeabi-v7a:thumbv7neon-linux-androideabi x86_64:x86_64-linux-android x86:i686-linux-android"
IOS="aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios"

# Skip what is already built, from these versions
VERSION="$COMMIT rust-$RUST ours-$(cat "$ROOT"/cpp/tinyasr/{vad.rs,transcribe.h,detect.h,file.h} "$ROOT/android/src/main/cpp/tinyasrrn.cpp" | cksum | cut -d" " -f1)"
stamp() { [[ $1 == ios ]] && echo "$ROOT/ios/Frameworks/tinyasr.version" || echo "$ROOT/android/tinyasr/version"; }
todo=""
for platform in $WANT; do
  if [[ $platform == ios && "$(uname)" != Darwin ]]; then
    echo "Skipping tinyasr.xcframework: requires macOS" >&2
    continue
  fi
  built=1
  [[ "$(cat "$(stamp "$platform")" 2>/dev/null)" == "$VERSION" ]] || built=0
  if [[ $platform == ios ]]; then
    [[ -d "$XCFRAMEWORK" ]] || built=0
  else
    for pair in $ANDROID; do [[ -f "$ROOT/android/tinyasr/${pair%%:*}/libtinyasr.so" ]] || built=0; done
  fi
  if [[ $built == 1 && $FORCE == 0 ]]; then
    echo "TinyASR for $platform already built (use --force to rebuild)"
  else
    todo="$todo $platform"
  fi
done
[[ -n "$todo" ]] || exit 0

[[ -d /opt/homebrew/opt/rustup/bin ]] && PATH="/opt/homebrew/opt/rustup/bin:$PATH" # keg-only in Homebrew
command -v rustup >/dev/null || { echo "rustup not found (brew install rustup, or https://rustup.rs)" >&2; exit 1; }

if [[ $todo == *android* ]]; then
  [[ "$(uname)" == Darwin ]] && SDK="$HOME/Library/Android/sdk" || SDK="$HOME/Android/Sdk"
  NDK="${ANDROID_NDK_HOME:-$(ls -d "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$SDK}}"/ndk/* 2>/dev/null | sort -V | tail -1 || true)}"
  CLANG=$(ls "$NDK"/toolchains/llvm/prebuilt/*/bin/clang 2>/dev/null | head -1 || true)
  [[ -n "$CLANG" ]] || { echo "Android NDK not found (set ANDROID_NDK_HOME)" >&2; exit 1; }
fi

mkdir -p "$BUILD"
SRC="${TINYASR_SRC:-$BUILD/src}"
if [[ -z "${TINYASR_SRC:-}" && ! -d "$SRC/.git" ]]; then
  git init -q "$SRC"
  git -C "$SRC" remote add origin "$REPO"
fi
if [[ -z "${TINYASR_SRC:-}" ]]; then
  git -C "$SRC" sparse-checkout set src include
  git -C "$SRC" fetch -q --depth 1 --filter=blob:none origin "$COMMIT"
  git -C "$SRC" checkout -q --force "$COMMIT"
fi
[[ "$(git -C "$SRC" rev-parse HEAD)" == "$COMMIT" ]] || { echo "$SRC is not at TinyASR commit $COMMIT" >&2; exit 1; }
[[ -z "$(git -C "$SRC" status --porcelain)" ]] || { echo "$SRC has local changes" >&2; exit 1; }
for header in tinyasr.h tinylid.h; do
  cmp -s "$SRC/include/$header" "$ROOT/cpp/tinyasr/$header" ||
    { echo "cpp/tinyasr/$header differs from this TinyASR version's header" >&2; exit 1; }
done

targets=""
[[ $todo == *android* ]] && for pair in $ANDROID; do targets="$targets ${pair#*:}"; done
[[ $todo == *ios* ]] && targets="$targets $IOS"
rustup toolchain install "$RUST" --profile minimal $(printf -- '--target %s ' $targets) >/dev/null

# Our crate: TinyASR unmodified, plus vad.rs. A copy inside the crate's folder, as symbol names would
# otherwise depend on where TinyASR's folder is
CRATE="$BUILD/crate"
rm -rf "$CRATE"
mkdir -p "$CRATE/src" "$CRATE/tinyasr"
cp "$ROOT/cpp/tinyasr/vad.rs" "$CRATE/src/lib.rs"
cp -R "$SRC/Cargo.toml" "$SRC/src" "$CRATE/tinyasr/"
cat > "$CRATE/Cargo.toml" <<'TOML'
[package]
name = "tinyasr-rn"
version = "0.0.0"
edition = "2024"

[lib]
name = "tinyasr_rn"
crate-type = ["staticlib"]

[dependencies]
tinyasr = { path = "tinyasr", features = ["c-api"] }

# As in TinyASR's own Cargo.toml: a dependency's profile isn't used
[profile.release]
opt-level = 3
lto = "thin"
codegen-units = 1
panic = "abort"
TOML

# The same bytes wherever it is built: no local paths, no debug info. Separated by \x1f, because
# RUSTFLAGS would split paths at spaces
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=home"$'\x1f'"--remap-path-prefix=$CRATE=tinyasr"$'\x1f'"-Cstrip=debuginfo"
export ZERO_AR_DATE=1 # no timestamps in the static libraries
export CARGO_TARGET_DIR="$BUILD/target" IPHONEOS_DEPLOYMENT_TARGET=$IOS_MIN
echo "==> Building TinyASR ${COMMIT:0:7} for$targets"
# Not --locked: there are no other dependencies, and TinyASR doesn't publish a Cargo.lock
rustup run "$RUST" cargo build --quiet --release \
  --manifest-path "$CRATE/Cargo.toml" $(printf -- '--target %s ' $targets)

for target in $targets; do mv "$BUILD/target/$target/release/libtinyasr_rn.a" "$BUILD/target/$target/release/libtinyasr.a"; done
lib() { echo "$BUILD/target/$1/release/libtinyasr.a"; }

if [[ $todo == *android* ]]; then
  # Linked into a shared library here rather than in the app's build: under 1 MB instead of the
  # static library's 30. Only the C API is exported, so everything unused is dropped
  echo '{ global: tinyasr_*; tinylid_*; local: *; };' > "$BUILD/exports.map"
  symbols=$(grep -ohE '\btiny(asr|lid)_[a-z_]+\(' "$ROOT"/cpp/tinyasr/{transcribe,detect,file}.h "$ROOT/android/src/main/cpp/tinyasrrn.cpp" |
    tr -d '(' | sort -u)
  for pair in $ANDROID; do
    abi=${pair%%:*} target=${pair#*:}
    mkdir -p "$ROOT/android/tinyasr/$abi"
    # 16 KB pages: required on 64-bit devices since Android 15
    "$CLANG" --target="${target/thumbv7neon/armv7a}$ANDROID_MIN" -shared -Wl,-soname,libtinyasr.so \
      -Wl,-z,max-page-size=16384 -Wl,--gc-sections -Wl,-s -Wl,--no-undefined \
      -Wl,--version-script="$BUILD/exports.map" $(printf -- '-Wl,-u,%s ' $symbols) \
      "$(lib "$target")" -lc -lm -ldl -o "$ROOT/android/tinyasr/$abi/libtinyasr.so"
  done
  echo "$VERSION" > "$(stamp android)"
  echo "==> Built android/tinyasr"
fi
if [[ $todo == *ios* ]]; then
  mkdir -p "$BUILD/sim" "$(dirname "$XCFRAMEWORK")"
  lipo -create "$(lib aarch64-apple-ios-sim)" "$(lib x86_64-apple-ios)" -output "$BUILD/sim/libtinyasr.a"
  # Static libraries, so the app's linker drops what is unused; without debug symbols
  strip -S "$(lib aarch64-apple-ios)" "$BUILD/sim/libtinyasr.a" 2>/dev/null
  rm -rf "$XCFRAMEWORK"
  xcodebuild -create-xcframework -library "$(lib aarch64-apple-ios)" -library "$BUILD/sim/libtinyasr.a" \
    -output "$XCFRAMEWORK" >/dev/null
  echo "$VERSION" > "$(stamp ios)"
  echo "==> Built ios/Frameworks/tinyasr.xcframework"
fi
[[ -n "${KEEP_BUILD:-}" ]] || rm -rf "$BUILD"
