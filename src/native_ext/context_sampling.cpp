/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "context_sampling.h"
#include "khash.h"
#include "memory_profiling.h"
#include "profiling_constants.h"
#include "stack_array_cache.h"
#include "trace_id_set.h"
#include "util/modp_numtoa.h"
#include "util/platform.h"
#include "xxhash/xxhash.h"
#include <nan.h>
#include <node.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <uv.h>

namespace Splunk {
namespace ContextSampling {
namespace {

// This is an interrupt-point JavaScript sampler, not V8's CPU tick sampler.
// The requester thread NEVER inspects V8 handles. All heap access happens in
// an API interrupt on the isolate thread, where allocation is permitted but
// executing JavaScript is not. In particular, do not use Map::Get here: it
// calls a JavaScript builtin. Node owns CPED; we only read its ALS frame.
struct Frame {
  uint32_t fileOffset;
  uint32_t fileLength;
  uint32_t nameOffset;
  uint32_t nameLength;
  int line;
  int column;
};
static_assert(sizeof(Frame) == 4 * sizeof(uint32_t) + 2 * sizeof(int),
              "Bytewise stack comparison requires frames without padding");

// One allocation owns the header, Frame array, and UTF-8 bytes. Offsets keep
// the block relocatable, so a completed capture can be copied atomically into
// each profiler without allocating individual strings or partial stacks.
struct Sample {
  Sample *next;
  size_t byteSize;
  int64_t timestamp;
  char context[24];
  uint32_t frameCount;
  bool hasContext;
};

// The stack key is the packed frames and strings following the sample header.
khint_t StackHash(const Sample *sample) {
  return static_cast<khint_t>(
      XXH3_64bits(sample + 1, sample->byteSize - sizeof(Sample)));
}

bool SameStack(const Sample *left, const Sample *right) {
  return left->frameCount == right->frameCount &&
         left->byteSize == right->byteSize &&
         memcmp(left + 1, right + 1, left->byteSize - sizeof(Sample)) == 0;
}

KHASH_INIT(StackIds, const Sample *, uint32_t, 1, StackHash, SameStack);

struct Profiler {
  char name[64];
  size_t nameLength;
  int64_t interval;
  int64_t activeInterval;
  uint64_t bufferedWindowMicros;
  size_t sampleLimit;
  size_t byteLimit;
  int64_t nextSample;
  int64_t startTime;
  int64_t wallStartTime;
  bool filtered;
  bool activeFiltered;
  bool running;
  size_t sampleBytes;
  size_t sampleCount;
  uint64_t droppedSamples;
  TraceIdSet::Table *filters;
  khash_t(StackIds) *stackIds;
  Sample *firstSample;
  Sample *lastSample;
};

struct State {
  v8::Isolate *isolate = nullptr;
  v8::Global<v8::Object> storage;
  Profiler profilers[kMaxProfilers]{};
  size_t profilerCount = 0;
  Sample *capture = nullptr;
  uv_thread_t thread;
  uv_mutex_t mutex;
  uv_cond_t condition;
  bool initialized = false;
  bool threadStarted = false;
  bool collecting = false;
  // The following three fields are protected by mutex. All profiler/handle
  // state above is accessed exclusively on the isolate thread.
  bool shutdown = false;
  bool pending = false;
  uint64_t intervalNanos = 0;
};

// The addon is not context-aware (like the existing native profilers). Keep
// callback data alive until process exit: an interrupt queued before cleanup
// may never execute, and must never hold a pointer to freed per-run state.
State state;

v8::Local<v8::String> String(const char *value) {
  return Nan::New(value).ToLocalChecked();
}

v8::Local<v8::String> Decimal(int64_t value) {
  char buffer[24];
  const size_t length = modp_litoa10(value, buffer);
  return Nan::New(buffer, static_cast<int>(length)).ToLocalChecked();
}

void ClearSamples(Profiler *profiler) {
  // Stack ID keys point into the sample list. Clear them before freeing it.
  if (profiler->stackIds && kh_size(profiler->stackIds)) {
    kh_clear(StackIds, profiler->stackIds);
  }
  Sample *sample = profiler->firstSample;
  while (sample) {
    Sample *next = sample->next;
    free(sample);
    sample = next;
  }
  profiler->firstSample = nullptr;
  profiler->lastSample = nullptr;
  profiler->sampleCount = 0;
  profiler->sampleBytes = 0;
}

void Set(v8::Local<v8::Object> object, const char *key,
         v8::Local<v8::Value> value) {
  Nan::DefineOwnProperty(object, String(key), value);
}

#if NODE_MAJOR_VERSION >= 24
constexpr size_t kMinSampleBytes = sizeof(Sample) + sizeof(Frame);
constexpr int kMaxFrames = 128;
constexpr size_t kMaxStringBytes = 1024;
constexpr size_t kCaptureBytes =
    sizeof(Sample) + kMaxFrames * (sizeof(Frame) + 2 * kMaxStringBytes);

struct StorageLookup {
  v8::Isolate *isolate;
  v8::Local<v8::Object> key;
  v8::Global<v8::Value> value;
  bool matchedKey = false;
  bool found = false;
};

v8::Array::CallbackResult
FindStorage(uint32_t index, v8::Local<v8::Value> element, void *data) {
  auto *lookup = static_cast<StorageLookup *>(data);
  if (index % 2 == 0) {
    lookup->matchedKey = element->StrictEquals(lookup->key);
  } else if (lookup->matchedKey) {
    // Array::Iterate explicitly permits retaining its element in a Global,
    // but not in a Local. Do not allocate V8 objects inside this callback.
    lookup->value.Reset(lookup->isolate, element);
    lookup->found = true;
    return v8::Array::CallbackResult::kBreak;
  }
  return v8::Array::CallbackResult::kContinue;
}

bool ReadStorage(v8::Isolate *isolate, v8::Local<v8::Object> storage,
                 v8::Local<v8::Value> *value) {
  if (!isolate->InContext()) {
    return false;
  }
#if NODE_MAJOR_VERSION >= 26
  auto data = isolate->GetContinuationPreservedEmbedderDataV2();
  if (data.IsEmpty() || !data->IsValue()) {
    return false;
  }
  auto frame = data.As<v8::Value>();
#else
  auto frame = isolate->GetContinuationPreservedEmbedderData();
#endif
  if (frame.IsEmpty() || !frame->IsMap()) {
    return false;
  }
  // AsArray produces a fresh packed array with own data elements only.
  // Iterating it cannot invoke application accessors or modified prototypes.
  auto entries = frame.As<v8::Map>()->AsArray();
  if (!entries->SetPrototypeV2(isolate->GetCurrentContext(), v8::Null(isolate))
           .FromMaybe(false)) {
    return false;
  }
  StorageLookup lookup{isolate, storage, {}, false, false};
  if (entries->Iterate(isolate->GetCurrentContext(), FindStorage, &lookup)
          .IsNothing() ||
      !lookup.found) {
    return false;
  }
  *value = lookup.value.Get(isolate);
  return true;
}

uint32_t CopyString(v8::Isolate *isolate, v8::Local<v8::String> value,
                    const char *fallback, char *target) {
  if (value.IsEmpty() || value->Length() == 0) {
    const size_t length = strlen(fallback);
    memcpy(target, fallback, length);
    return static_cast<uint32_t>(length);
  }
  return static_cast<uint32_t>(value->WriteUtf8V2(
      isolate, target, kMaxStringBytes,
      v8::String::WriteFlags::kReplaceInvalidUtf8));
}

bool AcceptsSample(const Profiler *profiler, const Sample &sample) {
  return !profiler->activeFiltered ||
         (sample.hasContext &&
          TraceIdSet::Contains(profiler->filters, sample.context));
}

bool AdvanceDeadlineIfDue(Profiler *profiler, int64_t timestamp) {
  if (!profiler->running || timestamp < profiler->nextSample) {
    return false;
  }
  // Skip missed ticks while keeping this profiler on its original schedule.
  const int64_t elapsed = timestamp - profiler->nextSample;
  const int64_t periods = elapsed / profiler->activeInterval + 1;
  profiler->nextSample += periods * profiler->activeInterval;
  return true;
}

void Capture(v8::Isolate *isolate) {
  if (state.collecting || !isolate->InContext() ||
      isolate->IsExecutionTerminating()) {
    return;
  }
  const int64_t timestamp = HrTime();
  Profiler *recipients[kMaxProfilers];
  size_t dueCount = 0;
  for (size_t i = 0; i < state.profilerCount; i++) {
    auto *profiler = &state.profilers[i];
    if (AdvanceDeadlineIfDue(profiler, timestamp) &&
        (!profiler->activeFiltered || !TraceIdSet::IsEmpty(profiler->filters))) {
      recipients[dueCount++] = profiler;
    }
  }
  if (dueCount == 0) {
    return;
  }

  v8::HandleScope handles(isolate);
  v8::TryCatch errors(isolate);
  v8::Isolate::DisallowJavascriptExecutionScope noJavascript(
      isolate, v8::Isolate::DisallowJavascriptExecutionScope::THROW_ON_FAILURE);
  Sample sample{};
  sample.timestamp = timestamp;
  if (!state.storage.IsEmpty()) {
    v8::Local<v8::Value> token;
    if (ReadStorage(isolate, state.storage.Get(isolate), &token) &&
        token->IsUint8Array()) {
      auto bytes = token.As<v8::Uint8Array>();
      if (bytes->ByteLength() == sizeof(sample.context)) {
        sample.hasContext =
            bytes->CopyContents(sample.context, sizeof(sample.context)) ==
            sizeof(sample.context);
      }
    }
  }
  if (errors.HasCaught()) {
    return;
  }
  // Keep the profilers that can store this sample at the front of the list.
  size_t recipientCount = 0;
  for (size_t i = 0; i < dueCount; i++) {
    auto *profiler = recipients[i];
    if (!AcceptsSample(profiler, sample)) {
      continue;
    }
    if (profiler->sampleCount >= profiler->sampleLimit ||
        profiler->byteLimit - profiler->sampleBytes < kMinSampleBytes) {
      profiler->droppedSamples++;
      continue;
    }
    recipients[recipientCount++] = profiler;
  }
  if (recipientCount == 0) {
    return;
  }
  // These APIs capture the current synchronous JS stack without executing JS.
  // Do not enable async stack expansion: it would add suspended work.
  auto stack = v8::StackTrace::CurrentStackTrace(isolate, kMaxFrames,
                                                 v8::StackTrace::kDetailed);
  if (stack.IsEmpty() || errors.HasCaught() || stack->GetFrameCount() == 0) {
    return;
  }
  const int frameCount = stack->GetFrameCount();
  if (frameCount > kMaxFrames) {
    return;
  }
  if (!state.capture) {
    // Avoid a large C stack allocation near a V8 stack-check interrupt. This
    // scratch block is shared by all profilers and allocated only on first use.
    state.capture = static_cast<Sample *>(malloc(kCaptureBytes));
    if (!state.capture) {
      for (size_t i = 0; i < recipientCount; i++) {
        recipients[i]->droppedSamples++;
      }
      return;
    }
  }
  auto *capture = state.capture;
  memcpy(capture, &sample, sizeof(sample));
  capture->frameCount = static_cast<uint32_t>(frameCount);
  auto *frames = reinterpret_cast<Frame *>(capture + 1);
  auto *data = reinterpret_cast<char *>(capture);
  size_t cursor = sizeof(Sample) + frameCount * sizeof(Frame);
  for (int i = 0; i < frameCount; i++) {
    auto frame = stack->GetFrame(isolate, i);
    frames[i].fileOffset = static_cast<uint32_t>(cursor);
    frames[i].fileLength =
        CopyString(isolate, frame->GetScriptName(), "unknown", data + cursor);
    cursor += frames[i].fileLength;
    frames[i].nameOffset = static_cast<uint32_t>(cursor);
    frames[i].nameLength =
        CopyString(isolate, frame->GetFunctionName(), "anonymous", data + cursor);
    cursor += frames[i].nameLength;
    frames[i].line = frame->GetLineNumber();
    frames[i].column = frame->GetColumn();
  }
  if (errors.HasCaught()) {
    return;
  }
  capture->byteSize = cursor;
  for (size_t i = 0; i < recipientCount; i++) {
    auto *profiler = recipients[i];
    if (capture->byteSize > profiler->byteLimit - profiler->sampleBytes) {
      profiler->droppedSamples++;
      continue;
    }
    auto *retained = static_cast<Sample *>(malloc(capture->byteSize));
    if (!retained) {
      profiler->droppedSamples++;
      continue;
    }
    memcpy(retained, capture, capture->byteSize);
    if (profiler->lastSample) {
      profiler->lastSample->next = retained;
    } else {
      profiler->firstSample = retained;
    }
    profiler->lastSample = retained;
    profiler->sampleCount++;
    profiler->sampleBytes += retained->byteSize;
  }
}
#endif

void Interrupt(v8::Isolate *isolate, void *) {
  uv_mutex_lock(&state.mutex);
  const bool active = !state.shutdown && state.intervalNanos != 0;
  uv_mutex_unlock(&state.mutex);
#if NODE_MAJOR_VERSION >= 24
  if (active) {
    Capture(isolate);
  }
#else
  (void)active;
  (void)isolate;
#endif
  uv_mutex_lock(&state.mutex);
  state.pending = false;
  uv_mutex_unlock(&state.mutex);
}

void RequestSamples(void *) {
  uv_mutex_lock(&state.mutex);
  while (!state.shutdown) {
    if (state.intervalNanos == 0) {
      uv_cond_wait(&state.condition, &state.mutex);
      continue;
    }
    const int result =
        uv_cond_timedwait(&state.condition, &state.mutex, state.intervalNanos);
    if (result == UV_ETIMEDOUT && !state.shutdown && state.intervalNanos != 0 &&
        !state.pending) {
      state.pending = true;
      state.isolate->RequestInterrupt(Interrupt, nullptr);
    }
  }
  uv_mutex_unlock(&state.mutex);
}

void UpdateRequesterInterval() {
  uint64_t interval = 0;
  for (size_t i = 0; i < state.profilerCount; i++) {
    const auto &profiler = state.profilers[i];
    if (profiler.running) {
      const auto candidate = static_cast<uint64_t>(profiler.activeInterval);
      if (interval == 0 || candidate < interval) {
        interval = candidate;
      }
    }
  }
  uv_mutex_lock(&state.mutex);
  if (state.intervalNanos != interval) {
    state.intervalNanos = interval;
    uv_cond_signal(&state.condition);
  }
  uv_mutex_unlock(&state.mutex);
}

void Cleanup(void *) {
  uv_mutex_lock(&state.mutex);
  state.shutdown = true;
  state.intervalNanos = 0;
  uv_cond_signal(&state.condition);
  uv_mutex_unlock(&state.mutex);
  if (state.threadStarted) {
    uv_thread_join(&state.thread);
    state.threadStarted = false;
  }
  state.storage.Reset();
  for (auto &profiler : state.profilers) {
    ClearSamples(&profiler);
    kh_destroy(StackIds, profiler.stackIds);
    TraceIdSet::Destroy(profiler.filters);
    profiler = {};
  }
  state.profilerCount = 0;
  free(state.capture);
  state.capture = nullptr;
  // Mutex/condition and State remain valid for any already queued interrupt.
}

NAN_METHOD(SetContextStorage) {
#if NODE_MAJOR_VERSION >= 24
  if (info.Length() != 1 || !info[0]->IsObject()) {
    Nan::ThrowTypeError(
        "Context sampler: an AsyncLocalStorage instance is required.");
    return;
  }
  if (!state.storage.IsEmpty() &&
      state.storage.Get(info.GetIsolate())->StrictEquals(info[0])) {
    return;
  }
  for (size_t i = 0; i < state.profilerCount; i++) {
    if (state.profilers[i].running) {
      Nan::ThrowError(
          "Context sampler: cannot replace context storage while profiling.");
      return;
    }
  }
  v8::Local<v8::Value> value;
  if (!ReadStorage(info.GetIsolate(), info[0].As<v8::Object>(), &value)) {
    Nan::ThrowError(
        "Context sampler requires Node.js 24+ with AsyncContextFrame enabled; "
        "register storage inside AsyncLocalStorage.run().");
    return;
  }
  state.storage.Reset(info.GetIsolate(), info[0].As<v8::Object>());
#else
  Nan::ThrowError("Context sampler requires Node.js 24 or newer.");
#endif
}

struct Options {
  char name[64];
  size_t nameLength;
  int64_t interval;
  uint64_t bufferedWindowMicros;
  bool filtered;
};

bool ReadOptions(const Nan::FunctionCallbackInfo<v8::Value> &info,
                 Options *options) {
  if (info.Length() < 1 || !info[0]->IsObject()) {
    Nan::ThrowTypeError("Context sampler: options required.");
    return false;
  }
  auto object = info[0].As<v8::Object>();
  v8::Local<v8::Value> name, interval, collectionInterval, filtered;
  if (!Nan::Get(object, String("name")).ToLocal(&name) ||
      !Nan::Get(object, String("samplingIntervalMicroseconds"))
           .ToLocal(&interval) ||
      !Nan::Get(object, String("collectionIntervalMs"))
           .ToLocal(&collectionInterval) ||
      !Nan::Get(object, String("onlyFilteredStacktraces")).ToLocal(&filtered)) {
    return false;
  }
  if (!name->IsString()) {
    Nan::ThrowTypeError("Context sampler: name required.");
    return false;
  }
  // A valid UTF-8 name cannot have more UTF-16 units than its 63-byte limit.
  // Checking first keeps Nan::Utf8String inside its fixed stack buffer.
  if (name.As<v8::String>()->Length() > 63) {
    Nan::ThrowRangeError(
        "Context sampler: name must contain 1 to 63 UTF-8 bytes.");
    return false;
  }
  Nan::Utf8String utf8(name);
  if (utf8.length() == 0 || utf8.length() > 63) {
    Nan::ThrowRangeError(
        "Context sampler: name must contain 1 to 63 UTF-8 bytes.");
    return false;
  }
  if (!interval->IsNumber()) {
    Nan::ThrowTypeError("Context sampler: samplingIntervalMicroseconds must be "
                        "a positive integer.");
    return false;
  }
  double micros = interval.As<v8::Number>()->Value();
  if (!(micros >= 1 && micros <= INT32_MAX) ||
      micros != static_cast<int64_t>(micros)) {
    Nan::ThrowRangeError("Context sampler: samplingIntervalMicroseconds must "
                         "be a positive 32-bit integer.");
    return false;
  }
#ifdef _WIN32
  // libuv truncates Windows condition waits to whole milliseconds.
  if (micros < 1000) {
    micros = 1000;
  }
#endif
  options->nameLength = static_cast<size_t>(utf8.length());
  memcpy(options->name, *utf8, options->nameLength);
  options->name[options->nameLength] = '\0';
  options->interval = static_cast<int64_t>(micros) * 1000;
  const double millis = collectionInterval->IsNumber()
      ? collectionInterval.As<v8::Number>()->Value()
      : kDefaultCollectionIntervalMs;
  options->bufferedWindowMicros = BufferedCollectionWindowMicros(millis);
  options->filtered = filtered->IsTrue();
  return true;
}

Profiler *FindHandle(const Nan::FunctionCallbackInfo<v8::Value> &info) {
  if (info.Length() < 1 || !info[0]->IsInt32()) {
    return nullptr;
  }
  const int handle = info[0].As<v8::Int32>()->Value();
  return handle >= 0 && static_cast<size_t>(handle) < state.profilerCount
             ? &state.profilers[handle]
             : nullptr;
}

int GetOrCreate(const Options &options, bool allowRunningUpdate) {
  size_t handle = 0;
  for (; handle < state.profilerCount; handle++) {
    const auto &profiler = state.profilers[handle];
    if (profiler.nameLength == options.nameLength &&
        memcmp(profiler.name, options.name, options.nameLength) == 0) {
      break;
    }
  }
  if (handle == kMaxProfilers) {
    char message[96];
    snprintf(message, sizeof(message),
             "Context sampler supports at most %zu named profilers. Reuse an existing name.",
             kMaxProfilers);
    Nan::ThrowRangeError(message);
    return -1;
  }
  auto &profiler = state.profilers[handle];
  if (handle == state.profilerCount) {
    profiler.filters = TraceIdSet::Create();
    if (!profiler.filters) {
      Nan::ThrowError("Context sampler: unable to allocate trace filters.");
      return -1;
    }
    memcpy(profiler.name, options.name, options.nameLength + 1);
    profiler.nameLength = options.nameLength;
    state.profilerCount++;
  } else if (profiler.running && !allowRunningUpdate) {
    Nan::ThrowError("Context sampler: profiler already running.");
    return -1;
  }
  // The current window keeps its sampling interval and limits until collection.
  profiler.interval = options.interval;
  profiler.bufferedWindowMicros = options.bufferedWindowMicros;
  profiler.filtered = options.filtered;
  return static_cast<int>(handle);
}

void ResetPeriod(Profiler *profiler) {
  ClearSamples(profiler);

  constexpr size_t kMinSamples = 10000;
  constexpr size_t kMinBytes = 16 * 1024 * 1024;
  constexpr size_t kBytesPerTick = 2 * 1024;
  constexpr size_t kMaxBytes = 128 * 1024 * 1024;
  const uint64_t ticks = ExpectedTicks(profiler->bufferedWindowMicros,
                                      profiler->interval / 1000);
  const size_t budgetedTicks = static_cast<size_t>(
      BoundedSampleCount(ticks, kMaxBytes / kBytesPerTick));
  const size_t budgetedBytes = budgetedTicks * kBytesPerTick;
  profiler->sampleLimit =
      budgetedTicks < kMinSamples ? kMinSamples : budgetedTicks;
  profiler->byteLimit = budgetedBytes < kMinBytes ? kMinBytes : budgetedBytes;
  profiler->droppedSamples = 0;
  profiler->startTime = HrTime();
  profiler->wallStartTime = MicroSecondsSinceEpoch() * 1000;
}

void ApplySamplingInterval(Profiler *profiler) {
  profiler->activeInterval = profiler->interval;
  profiler->nextSample = profiler->startTime + profiler->activeInterval;
  UpdateRequesterInterval();
}

bool Start(Profiler *profiler) {
  if (state.storage.IsEmpty()) {
    Nan::ThrowError(
        "Context sampler: configure AsyncLocalStorage before starting.");
    return false;
  }
  if (!state.threadStarted) {
    const int result = uv_thread_create(&state.thread, RequestSamples, nullptr);
    if (result != 0) {
      Nan::ThrowError("Context sampler: unable to create sampling thread.");
      return false;
    }
    state.threadStarted = true;
  }
  ResetPeriod(profiler);
  profiler->activeFiltered = profiler->filtered;
  profiler->running = true;
  ApplySamplingInterval(profiler);
  return true;
}

NAN_METHOD(GetOrCreateProfiler) {
  Options options;
  if (ReadOptions(info, &options)) {
    info.GetReturnValue().Set(GetOrCreate(options, true));
  }
}

NAN_METHOD(GetSamplingInterval) {
  const auto *profiler = FindHandle(info);
  if (profiler) {
    const auto nanos =
        profiler->running ? profiler->activeInterval : profiler->interval;
    info.GetReturnValue().Set(static_cast<int32_t>(nanos / 1000));
  }
}

NAN_METHOD(GetSampleCount) {
  const auto *profiler = FindHandle(info);
  if (profiler && profiler->running) {
    info.GetReturnValue().Set(static_cast<double>(profiler->sampleCount));
  }
}

NAN_METHOD(StartProfiler) {
  Options options;
  if (!ReadOptions(info, &options)) {
    return;
  }
  const int handle = GetOrCreate(options, false);
  if (handle < 0) {
    return;
  }
  if (Start(&state.profilers[handle])) {
    info.GetReturnValue().Set(handle);
  }
}

NAN_METHOD(StartCpuProfiler) {
  auto *profiler = FindHandle(info);
  info.GetReturnValue().Set(profiler && !profiler->running && Start(profiler));
}

v8::Local<v8::Array> BuildStack(const Sample *sample) {
  auto frames = Nan::New<v8::Array>(static_cast<int>(sample->frameCount));
  const auto *nativeFrames = reinterpret_cast<const Frame *>(sample + 1);
  const auto *data = reinterpret_cast<const char *>(sample);
  for (uint32_t j = 0; j < sample->frameCount; j++) {
    const auto &frame = nativeFrames[j];
    auto fields = Nan::New<v8::Array>(4);
    SetIndex(fields, 0,
             Nan::New(data + frame.fileOffset, static_cast<int>(frame.fileLength))
                 .ToLocalChecked());
    SetIndex(fields, 1,
             Nan::New(data + frame.nameOffset, static_cast<int>(frame.nameLength))
                 .ToLocalChecked());
    SetIndex(fields, 2, Nan::New(frame.line));
    SetIndex(fields, 3, Nan::New(frame.column));
    SetIndex(frames, j, fields);
  }
  return frames;
}

v8::Local<v8::Array> StackForSample(const Sample *sample,
                                    khash_t(StackIds) *ids,
                                    const StackArrayCache &stacks) {
  if (ids) {
    int inserted;
    const auto entry = kh_put(StackIds, ids, sample, &inserted);
    if (inserted >= 0) {
      auto &id = kh_val(ids, entry);
      if (inserted > 0) id = kh_size(ids) - 1;
      return stacks.GetOrCreate(id, [sample] { return BuildStack(sample); });
    }
  }
  // Export the sample even if the native cache could not allocate.
  return BuildStack(sample);
}

v8::Local<v8::Array> ConvertSamples(Profiler *profiler) {
  auto samples = Nan::New<v8::Array>(static_cast<int>(profiler->sampleCount));
  if (!profiler->firstSample) return samples;

  if (!profiler->stackIds) {
    profiler->stackIds = kh_init(StackIds);
  }
  auto *isolate = v8::Isolate::GetCurrent();
  StackArrayCache stacks(isolate);
  uint32_t index = 0;
  for (const auto *sample = profiler->firstSample; sample; sample = sample->next) {
    v8::HandleScope sampleScope(isolate);
    auto entry = Nan::New<v8::Object>();
    const int64_t timestamp =
        profiler->wallStartTime + sample->timestamp - profiler->startTime;
    Set(entry, "timestamp", Decimal(timestamp));
    Set(entry, "stacktrace", StackForSample(sample, profiler->stackIds, stacks));
    if (sample->hasContext) {
      Set(entry, "traceId",
          Nan::CopyBuffer(sample->context, 16).ToLocalChecked());
      Set(entry, "spanId",
          Nan::CopyBuffer(sample->context + 16, 8).ToLocalChecked());
    }
    SetIndex(samples, index++, entry);
  }
  return samples;
}

v8::Local<v8::Object> TakeProfile(Profiler *profiler) {
  // V8 allocation during conversion can service interrupts. Suppress captures
  // while traversing the sample buffer and avoid sampling the exporter itself.
  const bool wasCollecting = state.collecting;
  state.collecting = true;
  const int64_t started = HrTime();
  auto result = Nan::New<v8::Object>();
  Set(result, "startTimeNanos", Decimal(profiler->wallStartTime));
  Set(result, "samplingIntervalMicroseconds",
      Nan::New(static_cast<int32_t>(profiler->activeInterval / 1000)));
  Set(result, "stacktraces", ConvertSamples(profiler));
  Set(result, "droppedSamples",
      Nan::New(static_cast<double>(profiler->droppedSamples)));
  ResetPeriod(profiler);
  if (profiler->running && profiler->interval != profiler->activeInterval) {
    ApplySamplingInterval(profiler);
  }
  Set(result, "profilerStartDuration", Nan::New(0));
  Set(result, "profilerStopDuration", Nan::New(0));
  Set(result, "profilerProcessingStepDuration",
      Nan::New(static_cast<double>(HrTime() - started)));
  state.collecting = wasCollecting;
  return result;
}

NAN_METHOD(Collect) {
  auto *profiler = FindHandle(info);
  if (!profiler || !profiler->running) {
    info.GetReturnValue().SetNull();
    return;
  }
  info.GetReturnValue().Set(TakeProfile(profiler));
}

NAN_METHOD(Stop) {
  auto *profiler = FindHandle(info);
  if (!profiler || !profiler->running) {
    info.GetReturnValue().SetNull();
    return;
  }
  profiler->running = false;
  UpdateRequesterInterval();
  info.GetReturnValue().Set(TakeProfile(profiler));
}

NAN_METHOD(AddFilter) {
  auto *profiler = FindHandle(info);
  TraceIdSet::Id id;
  info.GetReturnValue().Set(
      profiler && TraceIdSet::ReadIdArgument(info, &id) &&
      TraceIdSet::Add(profiler->filters, id));
}

NAN_METHOD(RemoveFilter) {
  auto *profiler = FindHandle(info);
  TraceIdSet::Id id;
  if (profiler && TraceIdSet::ReadIdArgument(info, &id)) {
    TraceIdSet::Remove(profiler->filters, id);
  }
}

NAN_METHOD(Noop) {}

void Method(v8::Local<v8::Object> object, const char *name,
            Nan::FunctionCallback callback) {
  Set(object, name,
      Nan::GetFunction(Nan::New<v8::FunctionTemplate>(callback))
          .ToLocalChecked());
}

} // namespace

void Initialize(v8::Local<v8::Object> target) {
  if (!state.initialized) {
    state.isolate = v8::Isolate::GetCurrent();
    uv_mutex_init(&state.mutex);
    uv_cond_init(&state.condition);
    state.initialized = true;
    node::AddEnvironmentCleanupHook(state.isolate, Cleanup, nullptr);
  }
  auto sampler = Nan::New<v8::Object>();
  Method(sampler, "setContextStorage", SetContextStorage);
  Method(sampler, "getOrCreateCpuProfiler", GetOrCreateProfiler);
  Method(sampler, "getSamplingIntervalMicroseconds", GetSamplingInterval);
  Method(sampler, "getSampleCount", GetSampleCount);
  Method(sampler, "startCpuProfiler", StartCpuProfiler);
  Method(sampler, "start", StartProfiler);
  Method(sampler, "collect", Collect);
  Method(sampler, "stop", Stop);
  Method(sampler, "addTraceIdFilter", AddFilter);
  Method(sampler, "removeTraceIdFilter", RemoveFilter);
  Method(sampler, "enterContext", Noop);
  Method(sampler, "exitContext", Noop);
  Method(sampler, "startMemoryProfiling", Profiling::StartMemoryProfiling);
  Method(sampler, "stopMemoryProfiling", Profiling::StopMemoryProfiling);
  Method(sampler, "collectHeapProfile", Profiling::CollectHeapProfile);
  Set(target, "contextSampling", sampler);
}

} // namespace ContextSampling
} // namespace Splunk
