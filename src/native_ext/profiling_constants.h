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
constexpr int kMaxCollectionIntervalMs = 10 * 60 * 1000;

constexpr uint64_t BufferedCollectionWindowMicros(double millis) {
  // Cap the collection interval before adding headroom for a late collection.
  if (millis > kMaxCollectionIntervalMs) {
    millis = kMaxCollectionIntervalMs;
  }
  const uint64_t windowMillis =
      millis >= 1 ? static_cast<uint64_t>(millis) : 1;
  const uint64_t windowMicros = windowMillis * 1000;
  constexpr uint64_t kMinSlackMicros = 250000;
  const uint64_t quarterWindow = windowMicros / 4;
  const uint64_t slack =
      quarterWindow < kMinSlackMicros ? kMinSlackMicros : quarterWindow;
  return windowMicros + slack;
}

static_assert(BufferedCollectionWindowMicros(INT32_MAX) ==
                  BufferedCollectionWindowMicros(kMaxCollectionIntervalMs),
              "Oversized collection intervals must not grow profiler buffers");

constexpr uint64_t ExpectedTicks(uint64_t windowMicros,
                                 uint64_t intervalMicros) {
  return (windowMicros + intervalMicros - 1) / intervalMicros;
}

constexpr uint64_t BoundedSampleCount(uint64_t count, uint64_t maxCount) {
  return count < maxCount ? count : maxCount;
}
} // namespace Splunk
