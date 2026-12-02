/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#pragma once

#include <nan.h>
#include <stdint.h>

namespace Splunk {

inline void SetIndex(v8::Local<v8::Object> object, uint32_t index,
                     v8::Local<v8::Value> value) {
  // Define an own property so prototype setters cannot run during export.
  object->CreateDataProperty(v8::Isolate::GetCurrent()->GetCurrentContext(),
                             index, value).FromMaybe(false);
}

class StackArrayCache {
 public:
  explicit StackArrayCache(v8::Isolate *isolate) {
    // Use a null prototype so lookups only find stacks we cached.
    byId_ = v8::Object::New(isolate, v8::Null(isolate), nullptr, nullptr, 0);
  }

  template <typename BuildStack>
  v8::Local<v8::Array> GetOrCreate(uint32_t id, BuildStack build) const {
    v8::Local<v8::Value> cached;
    if (Nan::Get(byId_, id).ToLocal(&cached) && cached->IsArray()) {
      return cached.As<v8::Array>();
    }
    auto frames = build();
    SetIndex(byId_, id, frames);
    return frames;
  }

 private:
  v8::Local<v8::Object> byId_;
};

} // namespace Splunk
