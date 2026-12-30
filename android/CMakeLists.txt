cmake_minimum_required(VERSION 3.22.1)
project(whisperstt)

set(CMAKE_CXX_STANDARD 17)

# whisper.cpp (MIT, https://github.com/ggml-org/whisper.cpp), git submodule pinned to v1.9.5 in ../cpp
set(WHISPER_CPP_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/whisper.cpp)
if (NOT EXISTS ${WHISPER_CPP_DIR}/CMakeLists.txt)
    message(FATAL_ERROR "whisper.cpp not found at ${WHISPER_CPP_DIR}. Run: git submodule update --init")
endif ()

set(WHISPER_OPTIONS
    -DBUILD_SHARED_LIBS=OFF
    -DWHISPER_BUILD_EXAMPLES=OFF
    -DWHISPER_BUILD_TESTS=OFF
    -DWHISPER_BUILD_SERVER=OFF
    -DGGML_NATIVE=OFF
    -DGGML_OPENMP=OFF)

# libwhisperstt: baseline build that runs on every CPU of its ABI. On arm64 that means plain
# ARMv8.0 (Cortex-A53/A72/A73: Snapdragon 625/636/660, many Helio chips), which has no
# dot-product or fp16 arithmetic instructions.
foreach (opt ${WHISPER_OPTIONS})
    string(REGEX MATCH "^-D([^=]+)=(.*)$" _ ${opt})
    set(${CMAKE_MATCH_1} ${CMAKE_MATCH_2} CACHE BOOL "" FORCE)
endforeach ()
if (ANDROID_ABI STREQUAL "arm64-v8a")
    set(GGML_CPU_ARM_ARCH "armv8-a" CACHE STRING "" FORCE)
endif ()
add_subdirectory(${WHISPER_CPP_DIR} whisper.cpp)

add_library(whisperstt SHARED src/main/cpp/whispercppJNI.cpp)
target_link_libraries(whisperstt android log whisper)

# Debug builds default to -O0, which makes whisper.cpp ~10x slower
target_compile_options(whisperstt PRIVATE -O3)
foreach (t whisper ggml ggml-base ggml-cpu)
    if (TARGET ${t})
        target_compile_options(${t} PRIVATE -O3)
    endif ()
endforeach ()

# libwhisperstt_fp16 (arm64 only): the same code with dot-product + fp16 arithmetic, which every
# Cortex-A55/A75 and newer core has. WhisperCppEngine loads it only when /proc/cpuinfo lists
# asimddp and asimdhp on every core; executing these instructions elsewhere is a SIGILL.
# whisper.cpp's targets can't be added twice to one project, so this copy is a separate build.
if (ANDROID_ABI STREQUAL "arm64-v8a")
    include(ExternalProject)
    set(FP16_DIR ${CMAKE_CURRENT_BINARY_DIR}/whisper-fp16)
    set(FP16_LIBS
        ${FP16_DIR}/whisper.cpp/src/libwhisper.a
        ${FP16_DIR}/whisper.cpp/ggml/src/libggml.a
        ${FP16_DIR}/whisper.cpp/ggml/src/libggml-cpu.a
        ${FP16_DIR}/whisper.cpp/ggml/src/libggml-base.a)
    ExternalProject_Add(whisper_fp16_build
        SOURCE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/whisper-fp16
        BINARY_DIR ${FP16_DIR}
        CMAKE_ARGS
            -DCMAKE_TOOLCHAIN_FILE=${CMAKE_TOOLCHAIN_FILE}
            -DCMAKE_MAKE_PROGRAM=${CMAKE_MAKE_PROGRAM}
            -DANDROID_ABI=${ANDROID_ABI}
            -DANDROID_PLATFORM=${ANDROID_PLATFORM}
            -DANDROID_STL=${ANDROID_STL}
            -DCMAKE_BUILD_TYPE=Release
            -DWHISPER_CPP_DIR=${WHISPER_CPP_DIR}
            ${WHISPER_OPTIONS}
            -DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16
        BUILD_BYPRODUCTS ${FP16_LIBS}
        INSTALL_COMMAND "")

    add_library(whisperstt_fp16 SHARED src/main/cpp/whispercppJNI.cpp)
    add_dependencies(whisperstt_fp16 whisper_fp16_build)
    target_include_directories(whisperstt_fp16 PRIVATE
        ${WHISPER_CPP_DIR}/include ${WHISPER_CPP_DIR}/ggml/include)
    target_compile_options(whisperstt_fp16 PRIVATE -O3)
    target_link_libraries(whisperstt_fp16 android log
        -Wl,--start-group ${FP16_LIBS} -Wl,--end-group m dl)
endif ()

# libwhisperstt_tinyasr: JNI for TinyASR (Apache-2.0, https://github.com/dkaraush/tinyasr), whose
# libtinyasr.so is built from Rust by scripts/build-tinyasr.sh, so apps don't need a Rust toolchain.
# One build per ABI is enough: it picks its code path at run time. Without it (a checkout where the
# script hasn't run) the engine is left out, and loading a TinyASR model says so.
set(TINYASR_LIB ${CMAKE_CURRENT_SOURCE_DIR}/tinyasr/${ANDROID_ABI}/libtinyasr.so)
if (EXISTS ${TINYASR_LIB})
    add_library(tinyasr SHARED IMPORTED)
    set_target_properties(tinyasr PROPERTIES IMPORTED_LOCATION ${TINYASR_LIB})
    add_library(whisperstt_tinyasr SHARED src/main/cpp/tinyasrJNI.cpp)
    target_include_directories(whisperstt_tinyasr PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/tinyasr)
    target_compile_options(whisperstt_tinyasr PRIVATE -O3)
    target_link_libraries(whisperstt_tinyasr tinyasr android log)
else ()
    message(WARNING "No TinyASR library for ${ANDROID_ABI}: only Whisper models will work. Run scripts/build-tinyasr.sh")
endif ()
