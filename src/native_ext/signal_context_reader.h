/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef SPLUNK_SIGNAL_CONTEXT_READER_H
#define SPLUNK_SIGNAL_CONTEXT_READER_H

#include <stdint.h>
#include <v8.h>

namespace Splunk {
namespace SignalContextReader {

bool IsSupported() noexcept;

// Register storage on the isolate thread using a positive Smi sentinel in the
// current ALS frame. On failure, *error receives a static message if requested.
bool Initialize(v8::Isolate *isolate, v8::Local<v8::Object> storage,
                const char **error);
bool IsInitialized() noexcept;

bool OwnsRegisteredIsolate() noexcept;
// The GC prologue runs before V8 starts moving objects.
uint32_t ReadAtGCStart() noexcept;

// Read the active ALS token using the sampled thread's SIGPROF ucontext.
// Zero means there is no token or the reader could not safely look it up.
uint32_t ReadSignalSafe(const void *signalContext) noexcept;

// Call on the isolate thread with sampling stopped or SIGPROF blocked.
void Reset();

} // namespace SignalContextReader
} // namespace Splunk

#endif
