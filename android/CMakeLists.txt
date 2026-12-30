cmake_minimum_required(VERSION 3.18)
project(tinyasrrn CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# TinyASR (Apache-2.0, https://github.com/dkaraush/tinyasr), built from Rust by scripts/build-tinyasr.sh
# and shipped in the npm package, so apps don't need a Rust toolchain. One build per ABI is enough: it
# picks its code path for the CPU at run time.
set(TINYASR_LIB ${CMAKE_CURRENT_SOURCE_DIR}/tinyasr/${ANDROID_ABI}/libtinyasr.so)
if (NOT EXISTS ${TINYASR_LIB})
    message(FATAL_ERROR "No TinyASR library for ${ANDROID_ABI}. In a clone of tinyasr.rn, run scripts/build-tinyasr.sh")
endif ()
add_library(tinyasr SHARED IMPORTED)
set_target_properties(tinyasr PROPERTIES IMPORTED_LOCATION ${TINYASR_LIB})

add_library(tinyasrrn SHARED src/main/cpp/tinyasrrn.cpp)
target_include_directories(tinyasrrn PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/tinyasr)
target_compile_options(tinyasrrn PRIVATE -O3)
# 16 KB pages: required on 64-bit devices since Android 15
target_link_options(tinyasrrn PRIVATE -Wl,-z,max-page-size=16384)
target_link_libraries(tinyasrrn tinyasr android log)
