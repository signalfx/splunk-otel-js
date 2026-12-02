/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#pragma once

#include "stack_array_cache.h"
#include <v8-profiler.h>

namespace Splunk {

// Each V8 node ID identifies one call path within a single CpuProfile.
class CpuProfileStackCache {
 public:
  using MakeFrame = v8::Local<v8::Array> (*)(const v8::CpuProfileNode *);

  CpuProfileStackCache(v8::Isolate *isolate, MakeFrame makeFrame,
                       uint32_t maxFrames = UINT32_MAX)
      : makeFrame_(makeFrame), maxFrames_(maxFrames), stacks_(isolate) {}

  v8::Local<v8::Array> Get(const v8::CpuProfileNode *leaf) const {
    if (!leaf) return Nan::New<v8::Array>();
    return stacks_.GetOrCreate(leaf->GetNodeId(), [this, leaf] {
      auto frames = Nan::New<v8::Array>();
      uint32_t depth = 0;
      const auto *node = leaf;
      while (node && depth < maxFrames_) {
        const auto *parent = node->GetParent();
        // Omit the synthetic root unless it was sampled directly.
        if (node == leaf || parent) SetIndex(frames, depth++, makeFrame_(node));
        node = parent;
      }
      return frames;
    });
  }

 private:
  MakeFrame makeFrame_;
  uint32_t maxFrames_;
  StackArrayCache stacks_;
};

} // namespace Splunk
