#include <gtest/gtest.h>

#include "answer.h"

TEST(Answer, Compute) { EXPECT_EQ(compute(), 42); }
