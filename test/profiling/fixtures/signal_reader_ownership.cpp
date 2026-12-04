/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "signal_context_reader.h"
#include <cstdlib>
#include <node.h>
#include <signal.h>
#if defined(__APPLE__)
#include <pthread.h>
#endif

namespace {
namespace Reader = Splunk::SignalContextReader;

struct GCReads {
  uint32_t beforeNestedGC = UINT32_MAX;
  uint32_t afterNestedGC = UINT32_MAX;
  uint32_t prologueToken = 0;
};

void ReadDuringGC(v8::Isolate *isolate, v8::GCType, v8::GCCallbackFlags, void *data) {
  auto *reads = static_cast<GCReads *>(data);
  if (reads->beforeNestedGC != UINT32_MAX) return;
  reads->beforeNestedGC = Reader::ReadSignalSafe().index;
  reads->prologueToken = Reader::ReadAtGCStart().index;
  isolate->LowMemoryNotification();
  reads->afterNestedGC = Reader::ReadSignalSafe().index;
}

void InitializeReader(const v8::FunctionCallbackInfo<v8::Value> &args) {
  auto *isolate = args.GetIsolate();
  const char *error = nullptr;
  if (!Reader::Initialize(isolate, args[0].As<v8::Object>(), &error)) {
    isolate->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8(isolate, error).ToLocalChecked()));
  }
}

void CheckOwnership(const v8::FunctionCallbackInfo<v8::Value> &args) {
  auto *isolate = args.GetIsolate();
  isolate->Exit(); // Still locked by this thread.
  const uint32_t afterExit = Reader::ReadSignalSafe().index;
  isolate->Enter();

  uint32_t whileUnlocked;
  {
    v8::Unlocker unlock(isolate); // Still current on this thread.
    whileUnlocked = Reader::ReadSignalSafe().index;
  }

  // This independent embedder callback runs without the sampler's GC cache.
  GCReads gc;
  isolate->AddGCPrologueCallback(ReadDuringGC, &gc);
  isolate->LowMemoryNotification();
  isolate->RemoveGCPrologueCallback(ReadDuringGC, &gc);
  const auto restoredToken = Reader::ReadSignalSafe().index;
  Reader::Reset();

  v8::Local<v8::Value> results[] = {
      v8::Integer::NewFromUnsigned(isolate, afterExit),
      v8::Integer::NewFromUnsigned(isolate, whileUnlocked),
      v8::Integer::NewFromUnsigned(isolate, gc.beforeNestedGC),
      v8::Integer::NewFromUnsigned(isolate, gc.afterNestedGC),
      v8::Integer::NewFromUnsigned(isolate, gc.prologueToken),
      v8::Integer::NewFromUnsigned(isolate, restoredToken)};
  args.GetReturnValue().Set(v8::Array::New(isolate, results, 6));
}

void RaiseSigprof(const v8::FunctionCallbackInfo<v8::Value> &args) {
  const uint32_t count = args[0].As<v8::Uint32>()->Value();
  for (uint32_t i = 0; i < count; ++i) {
    if (raise(SIGPROF) != 0) std::abort();
  }
}

#if defined(__APPLE__)
void SigprofDisposition(const v8::FunctionCallbackInfo<v8::Value> &args) {
  struct sigaction action;
  if (sigaction(SIGPROF, nullptr, &action) != 0) std::abort();
  const char *value = action.sa_handler == SIG_DFL ? "default"
                     : action.sa_handler == SIG_IGN ? "ignored"
                                                   : "handler";
  args.GetReturnValue().Set(
      v8::String::NewFromUtf8(args.GetIsolate(), value).ToLocalChecked());
}

void WithPendingSigprof(const v8::FunctionCallbackInfo<v8::Value> &args) {
  sigset_t mask, original, pending;
  sigemptyset(&mask);
  sigaddset(&mask, SIGPROF);
  if (pthread_sigmask(SIG_BLOCK, &mask, &original) != 0 ||
      pthread_kill(pthread_self(), SIGPROF) != 0 ||
      sigpending(&pending) != 0 || sigismember(&pending, SIGPROF) != 1) {
    std::abort();
  }
  const auto context = args.GetIsolate()->GetCurrentContext();
  auto result = args[0].As<v8::Function>()->Call(
      context, v8::Undefined(args.GetIsolate()), 0, nullptr);
  if (sigpending(&pending) != 0 || sigismember(&pending, SIGPROF) != 0 ||
      pthread_sigmask(SIG_SETMASK, &original, nullptr) != 0) {
    std::abort();
  }
  if (!result.IsEmpty()) args.GetReturnValue().Set(result.ToLocalChecked());
}
#endif
} // namespace

NODE_MODULE_INIT() {
  NODE_SET_METHOD(exports, "initializeReader", InitializeReader);
  NODE_SET_METHOD(exports, "checkOwnership", CheckOwnership);
  NODE_SET_METHOD(exports, "raiseSigprof", RaiseSigprof);
#if defined(__APPLE__)
  NODE_SET_METHOD(exports, "sigprofDisposition", SigprofDisposition);
  NODE_SET_METHOD(exports, "withPendingSigprof", WithPendingSigprof);
#endif
}
