# Second build of whisper.cpp with dot-product + fp16 arithmetic, run by ../CMakeLists.txt as an
# ExternalProject. whisper.cpp is added as a subdirectory, not built as the top-level project: as
# the top-level project it reads files the npm package leaves out (bindings/javascript) and runs git.
cmake_minimum_required(VERSION 3.22.1)
project(whisper_fp16 C CXX)
add_subdirectory(${WHISPER_CPP_DIR} whisper.cpp)
