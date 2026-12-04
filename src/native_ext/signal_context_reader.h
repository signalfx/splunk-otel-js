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

// The tagged object address is valid only for the current lookup on the
// isolate thread. The registry checks it against its GC-updated weak handle.
struct Token {
  uintptr_t address;
  uint32_t index;
};

bool OwnsRegisteredIsolate() noexcept;
// The GC prologue runs before V8 starts moving objects.
Token ReadAtGCStart() noexcept;

// Read the active ALS token on the interrupted isolate thread.
// An empty result has a zero address.
Token ReadSignalSafe() noexcept;

// Call on the isolate thread with sampling stopped or SIGPROF blocked.
void Reset();

} // namespace SignalContextReader
} // namespace Splunk

#endif
