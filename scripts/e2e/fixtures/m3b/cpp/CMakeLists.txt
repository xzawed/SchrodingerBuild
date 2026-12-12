cmake_minimum_required(VERSION 3.25)
project(m3b_cpp_fixture LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# clangd finds build/compile_commands.json and builds its background index from it.
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

find_package(GTest REQUIRED)

# The debug target: main.cpp calls compute() from answer.c, so one program covers .cpp and .c.
add_executable(m3b-main src/main.cpp src/answer.c)

# GLOB, so the harness's canary test (tests/canary_test.cpp) is built with the others.
file(GLOB M3B_TESTS CONFIGURE_DEPENDS tests/*.cpp)
add_executable(m3b_test ${M3B_TESTS} src/answer.c)
target_include_directories(m3b_test PRIVATE src)
target_link_libraries(m3b_test PRIVATE GTest::gtest_main)

# The hot reload server (m3b-watch).
add_executable(m3b-serve src/m3b_serve.cpp)
