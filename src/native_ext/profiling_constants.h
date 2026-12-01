/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace Splunk {
constexpr size_t kMaxProfilers = 2; // Continuous and snapshot profiling.
constexpr int kDefaultCollectionIntervalMs = 30000;

constexpr uint64_t BufferedCollectionWindowMicros(double millis) {
  // Match Node's setInterval delay and allow for a late collection.
  const uint64_t windowMillis =
      millis >= 1 && millis <= INT32_MAX ? static_cast<uint64_t>(millis) : 1;
  const uint64_t windowMicros = windowMillis * 1000;
  constexpr uint64_t kMinSlackMicros = 250000;
  const uint64_t quarterWindow = windowMicros / 4;
  const uint64_t slack =
      quarterWindow < kMinSlackMicros ? kMinSlackMicros : quarterWindow;
  return windowMicros + slack;
}

constexpr uint64_t ExpectedTicks(uint64_t windowMicros,
                                 uint64_t intervalMicros) {
  return (windowMicros + intervalMicros - 1) / intervalMicros;
}

constexpr uint64_t BoundedSampleCount(uint64_t count, uint64_t maxCount) {
  return count < maxCount ? count : maxCount;
}
} // namespace Splunk
