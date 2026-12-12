cmake_minimum_required(VERSION 3.25)
project(sbuild_example_cpp LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# The sealed artifact is one executable, so the marker goes in at compile time (like go:embed in the Go example).
# A changed canary.txt makes the next build configure again.
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS canary.txt)
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/canary.txt" SBUILD_CANARY)
string(STRIP "${SBUILD_CANARY}" SBUILD_CANARY)

add_executable(sbuild-example-cpp src/server.cpp src/body.c)
set_source_files_properties(src/body.c PROPERTIES COMPILE_DEFINITIONS "SBUILD_CANARY=\"${SBUILD_CANARY}\"")
