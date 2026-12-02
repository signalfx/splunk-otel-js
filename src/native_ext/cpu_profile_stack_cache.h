/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#pragma once

#include <nan.h>
#include <stdint.h>
#include <v8-profiler.h>

namespace Splunk {

inline void SetIndex(v8::Local<v8::Object> object, uint32_t index,
                     v8::Local<v8::Value> value) {
  object->CreateDataProperty(v8::Isolate::GetCurrent()->GetCurrentContext(),
                             index, value).FromMaybe(false);
}

// Each V8 node ID identifies one call path within a single CpuProfile.
class CpuProfileStackCache {
 public:
  using MakeFrame = v8::Local<v8::Array> (*)(const v8::CpuProfileNode *);

  CpuProfileStackCache(v8::Isolate *isolate, MakeFrame makeFrame,
                       uint32_t maxFrames = UINT32_MAX)
      : makeFrame_(makeFrame), maxFrames_(maxFrames) {
    // Use a null prototype so lookups only find leaf IDs we cached.
    stacksByLeaf_ = v8::Object::New(isolate, v8::Null(isolate), nullptr,
                                    nullptr, 0);
  }

  v8::Local<v8::Array> Get(const v8::CpuProfileNode *leaf) const {
    if (!leaf) return Nan::New<v8::Array>();
    const uint32_t id = leaf->GetNodeId();
    v8::Local<v8::Value> cached;
    if (Nan::Get(stacksByLeaf_, id).ToLocal(&cached) && cached->IsArray()) {
      return cached.As<v8::Array>();
    }

    auto frames = Nan::New<v8::Array>();
    uint32_t depth = 0;
    const auto *node = leaf;
    while (node && depth < maxFrames_) {
      const auto *parent = node->GetParent();
      // Omit the synthetic root unless it was sampled directly.
      if (node == leaf || parent) SetIndex(frames, depth++, makeFrame_(node));
      node = parent;
    }
    SetIndex(stacksByLeaf_, id, frames);
    return frames;
  }

 private:
  MakeFrame makeFrame_;
  uint32_t maxFrames_;
  v8::Local<v8::Object> stacksByLeaf_;
};

} // namespace Splunk
