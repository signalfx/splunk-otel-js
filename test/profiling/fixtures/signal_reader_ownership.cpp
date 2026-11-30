/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "signal_context_reader.h"
#include <node.h>
#include <ucontext.h>

namespace {
namespace Reader = Splunk::SignalContextReader;
int stackProbes = 0;
bool returnFrame = false;

void CheckOwnership(const v8::FunctionCallbackInfo<v8::Value> &args) {
  auto *isolate = args.GetIsolate();
  const char *error = nullptr;
  if (!Reader::Initialize(isolate, args[0].As<v8::Object>(), &error)) {
    isolate->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8(isolate, error).ToLocalChecked()));
    return;
  }

  ucontext_t context{};
  stackProbes = 0;
  isolate->Exit(); // Still locked by this thread.
  Reader::ReadSignalSafe(&context);
  const int afterExit = stackProbes;
  isolate->Enter();

  {
    v8::Unlocker unlock(isolate); // Still current on this thread.
    Reader::ReadSignalSafe(&context);
  }
  const int whileUnlocked = stackProbes - afterExit;

  returnFrame = true;
  const auto token = Reader::ReadSignalSafe(&context);
  returnFrame = false;
  Reader::Reset();

  v8::Local<v8::Value> results[] = {
      v8::Integer::New(isolate, afterExit),
      v8::Integer::New(isolate, whileUnlocked),
      v8::Integer::New(isolate, stackProbes),
      v8::Integer::NewFromUnsigned(isolate, token)};
  args.GetReturnValue().Set(v8::Array::New(isolate, results, 4));
}
} // namespace

// The test links the reader to this probe. It only supplies a frame for the
// final lookup, when the thread owns the isolate again.
void v8::Isolate::GetStackSample(const v8::RegisterState &, void **, size_t,
                                 v8::SampleInfo *sample) {
  ++stackProbes;
  sample->frames_count = returnFrame ? 1 : 0;
}

NODE_MODULE_INIT() {
  NODE_SET_METHOD(exports, "checkOwnership", CheckOwnership);
}
