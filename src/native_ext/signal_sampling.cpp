/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "signal_sampling.h"
#include "cpu_profile_stack_cache.h"
#include "profiling_constants.h"
#include "signal_context_reader.h"
#include "signal_sampling_compat.h"
#include "memory_profiling.h"
#include "tinystl/new.h"
#include "trace_id_set.h"
#include "util/hex.h"
#include "util/modp_numtoa.h"
#include "util/platform.h"
#include <errno.h>
#include <math.h>
#include <nan.h>
#include <node.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <v8-profiler.h>
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
#include <signal.h>
#if defined(__APPLE__)
#include <mach/mach_time.h>
#include <pthread.h>
#else
#include <time.h>
#endif
#endif

namespace Splunk {
namespace SignalSampling {
namespace {
v8::Local<v8::String> String(const char *text) {
  return Nan::New(text).ToLocalChecked();
}
void Set(v8::Local<v8::Object> object, const char *key,
         v8::Local<v8::Value> value) {
  Nan::DefineOwnProperty(object, String(key), value);
}
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
constexpr size_t kMaxTokens = 65536;
constexpr int kMaxStackFrames = 128;
constexpr int kMaxStringBytes = 1024;

#if defined(__APPLE__)
// Darwin's sigprocmask can change the masks of other threads.
constexpr auto SetSignalMask = pthread_sigmask;
#else
constexpr auto SetSignalMask = sigprocmask;
#endif

// SIGPROF runs on the sampled isolate thread. Block it while publishing native
// registry/buffer changes. The signal handler never waits for a lock, allocates
// memory, creates handles, or runs JavaScript.
class BlockSignal {
 public:
  BlockSignal() {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGPROF);
    SetSignalMask(SIG_BLOCK, &set, &previous_);
  }
  ~BlockSignal() { SetSignalMask(SIG_SETMASK, &previous_, nullptr); }
 private:
  sigset_t previous_;
};

struct TraceContext {
  char traceId[16];
  char spanId[8];
};

struct TokenSlot {
  TraceContext traceContext{};
  v8::Global<v8::Object> weakToken;
};

struct SignalSample {
  int64_t from;
  int64_t to;
  TraceContext traceContext;
  bool hasContext;
  bool selected;
};

constexpr size_t kMaxSignalRecords = (16 * 1024 * 1024) / sizeof(SignalSample);

struct SamplingSchedule {
  int intervalMicros;
  // Collection interval micros + slack (25%) microseconds.
  // Used for sample buffer sizing.
  uint64_t bufferedWindowMicros;
};

struct Profiler {
  char name[64];
  int nameLength;
  SamplingSchedule schedule;
  SamplingSchedule activeSchedule;
  // Filtering requested for the next collection window
  bool filtered;
  // Whether filtering is being used for the current collection
  bool activeFiltered;
  bool running;
  v8::CpuProfiler *v8Profiler;
  SignalSample *samples;
  size_t contextCapacity;
  size_t contextCount;
  uint64_t dropped;
  uint64_t registrationMissesAtStart;
  int64_t startTime;
  int64_t startupEndMicros;
  int64_t wallStartTime;
  int64_t startDuration;
  // All mutations and destruction run with SIGPROF blocked
  TraceIdSet::Table *filters;
};

enum class GcPhase : uint32_t { Inactive, WithoutSpan, WithSpan };

struct State {
  v8::Isolate *isolate = nullptr;
  v8::Global<v8::Object> storage;
  TokenSlot *tokens = nullptr;
  uint32_t *freeTokens = nullptr;
  size_t freeTokenCount = 0;
  Profiler *profilers[kMaxProfilers]{};
  size_t profilerCount = 0;
  Profiler *runningProfilers[kMaxProfilers]{};
  size_t runningProfilerCount = 0;
  GcPhase gcPhase = GcPhase::Inactive;
  TraceContext gcTraceContext{};
  uint64_t registrationMisses = 0;
  bool initialized = false;
  // Skip context capture while finishing a profile or shutting down
  bool busy = false;
};

// Process-lifetime storage: a signal already dispatched during teardown must
// never refer to freed state. Only this addon's main isolate is supported.
State state;
using Handler = void (*)(int, siginfo_t *, void *);
Handler previousHandler = nullptr;

static_assert(__atomic_always_lock_free(sizeof(Handler), nullptr),
              "Signal chaining requires lock-free pointers");

struct sigaction previousAction;
// Save the SIGPROF action before the first addon profiler starts. V8 may
// restore that action when its last sampler stops.
struct sigaction actionBeforeV8Start;
bool handlerInstalled = false;
Handler knownV8Handler = nullptr;

#if defined(__APPLE__)
// Darwin can allocate thread_local storage on first access, including on
// another thread whose signal we only need to forward to V8.
pthread_t sampledThread = nullptr;
static_assert(__atomic_always_lock_free(sizeof(pthread_t), nullptr),
              "Signal thread lookup requires lock-free pointers");
mach_timebase_info_data_t sampleTimebase{};

State *SampledState() noexcept {
  const auto owner = __atomic_load_n(&sampledThread, __ATOMIC_ACQUIRE);
  return owner && pthread_self() == owner ? &state : nullptr;
}

void SetSampledState(State *current) noexcept {
  __atomic_store_n(&sampledThread, current ? pthread_self() : nullptr,
                   __ATOMIC_RELEASE);
}
#else
// glibc's dynamic TLS lookup can allocate on first access in another thread.
// musl prepares TLS for all threads at dlopen/pthread_create, making its normal
// lookup signal-safe; it rejects initial-exec TLS in a dlopened addon.
#if defined(__GLIBC__)
__attribute__((tls_model("initial-exec")))
#endif
thread_local State *sampledState = nullptr;

State *SampledState() noexcept { return sampledState; }

void SetSampledState(State *current) noexcept { sampledState = current; }
#endif

const TraceContext *ResolveToken(const State &current,
                                 SignalContextReader::Token token) noexcept {
  if (!token.address || token.index >= kMaxTokens) return nullptr;
  const auto &slot = current.tokens[token.index];
  if (slot.weakToken.IsEmpty()) return nullptr;
  // A separately boxed copy of this index must not inherit the slot's IDs.
  using v8::internal::ValueHelper;
  const auto *owner = ValueHelper::HandleAsValue(slot.weakToken);
  return ValueHelper::ValueAsAddress(owner) == token.address ? &slot.traceContext
                                                             : nullptr;
}

void SetGcPhase(State &current, GcPhase phase) noexcept {
  __atomic_store(&current.gcPhase, &phase, __ATOMIC_RELEASE);
}

void BeforeGC(v8::Isolate *, v8::GCType, v8::GCCallbackFlags) {
  auto *current = SampledState();
  if (!current) return;

  // A signal during capture must see an empty cache until both IDs are ready.
  SetGcPhase(*current, GcPhase::WithoutSpan);
  __atomic_signal_fence(__ATOMIC_SEQ_CST);

  if (current->busy) return;

  const auto *traceContext =
      ResolveToken(*current, SignalContextReader::ReadAtGCStart());

  if (traceContext) {
    current->gcTraceContext = *traceContext;
    SetGcPhase(*current, GcPhase::WithSpan);
  }
}

void AfterGC(v8::Isolate *, v8::GCType, v8::GCCallbackFlags) {
  if (auto *current = SampledState()) {
    SetGcPhase(*current, GcPhase::Inactive);
  }
}

const TraceContext *ReadTraceContext(const State &current) noexcept {
  GcPhase phase;
  __atomic_load(&current.gcPhase, &phase, __ATOMIC_ACQUIRE);

  if (phase == GcPhase::Inactive) {
    return ResolveToken(current, SignalContextReader::ReadSignalSafe());
  }

  if (phase == GcPhase::WithSpan && SignalContextReader::OwnsRegisteredIsolate()) {
    return &current.gcTraceContext;
  }

  return nullptr;
}

int64_t MonotonicMicros() noexcept {
  // Match V8's TimeTicks::Now() exactly, including truncation order and +1.
#if defined(__APPLE__)
  const uint64_t ticks = mach_absolute_time();
#if NODE_MAJOR_VERSION == 24
  // Node 24 truncates to microseconds before applying the Mach timebase.
  return ticks / 1000 * sampleTimebase.numer / sampleTimebase.denom + 1;
#else
  // V8 14 applies the timebase before truncating (Node 25 and 26).
  return ticks * sampleTimebase.numer / (1000ULL * sampleTimebase.denom) + 1;
#endif
#else
  timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
  return static_cast<int64_t>(now.tv_sec) * 1000000 + now.tv_nsec / 1000 + 1;
#endif
}

void HandleSignal(int signal, siginfo_t *info, void *signalContext) {
  struct PreserveErrno {
    int value = errno;
    ~PreserveErrno() { errno = value; }
  } preserveErrno;

  const auto chainedSigprofHandler =
      __atomic_load_n(&previousHandler, __ATOMIC_ACQUIRE);

  if (!chainedSigprofHandler) return;

  auto *current = SampledState();

  if (!current || current->busy || current->runningProfilerCount == 0) {
    chainedSigprofHandler(signal, info, signalContext);
    return;
  }

  SignalSample sample{};
  sample.from = MonotonicMicros();
  // V8 uses the original interrupted registers to capture the executing stack.
  // Context lookup below happens before the interrupted JS thread can resume.
  chainedSigprofHandler(signal, info, signalContext);
  sample.to = MonotonicMicros();

  if (sample.from == 0 || sample.to == 0) return;

  bool contextRead = false;
  for (size_t i = 0; i < current->runningProfilerCount; ++i) {
    auto *profiler = current->runningProfilers[i];

    if (profiler->contextCount >= profiler->contextCapacity) {
      ++profiler->dropped;
      continue;
    }

    if (!contextRead) {
      if (const auto *traceContext = ReadTraceContext(*current)) {
        sample.traceContext = *traceContext;
        sample.hasContext = true;
      }
      contextRead = true;
    }

    sample.selected =
        !profiler->activeFiltered ||
        (sample.hasContext &&
         TraceIdSet::Contains(profiler->filters, sample.traceContext.traceId));

    profiler->samples[profiler->contextCount++] = sample;
  }
}

bool UsesHandler(const struct sigaction &action, Handler handler) {
  return handler && (action.sa_flags & SA_SIGINFO) &&
         action.sa_sigaction == handler;
}

bool SameHandler(const struct sigaction &left, const struct sigaction &right) {
  if ((left.sa_flags ^ right.sa_flags) & SA_SIGINFO) return false;
  return (left.sa_flags & SA_SIGINFO) ? left.sa_sigaction == right.sa_sigaction
                                      : left.sa_handler == right.sa_handler;
}

bool InstallHandler() {
  struct sigaction existing;
  if (sigaction(SIGPROF, nullptr, &existing) != 0) return false;
  if (handlerInstalled && UsesHandler(existing, HandleSignal)) return true;
  // Start V8's profiler first, so there is a real sampler to chain to.
  if (!(existing.sa_flags & SA_SIGINFO) || !existing.sa_sigaction ||
      existing.sa_sigaction == HandleSignal) return false;
  // Another wrapper may retain our handler as its forwarding target. Chaining
  // that wrapper back into ours on restart would recurse. Require the same V8
  // handler observed on first installation.
  if (knownV8Handler && existing.sa_sigaction != knownV8Handler) return false;
  knownV8Handler = existing.sa_sigaction;
  previousAction = existing;
  __atomic_store_n(&previousHandler, existing.sa_sigaction, __ATOMIC_RELEASE);
  struct sigaction replacement = existing;
  replacement.sa_sigaction = HandleSignal;
  // Keep SIGPROF blocked during the handler even if another consumer requested
  // recursive delivery. Each record buffer has one producer on this thread.
  replacement.sa_flags &= ~(SA_NODEFER | SA_RESETHAND);
  replacement.sa_flags |= SA_SIGINFO;
  sigaddset(&replacement.sa_mask, SIGPROF);
  if (sigaction(SIGPROF, &replacement, nullptr) != 0) return false;
  handlerInstalled = true;
  SetSampledState(&state);
  return true;
}

void RestoreHandler() {
  SetSampledState(nullptr);
  if (!handlerInstalled) return;
  struct sigaction existing;
  if (sigaction(SIGPROF, nullptr, &existing) == 0 &&
      UsesHandler(existing, HandleSignal)) {
    sigaction(SIGPROF, &previousAction, nullptr);
  }
  handlerInstalled = false;
  // Keep the forwarding target valid for an already-entered handler on another
  // thread or an application handler that still chains to ours.
}

class ApplicationSigprofAction {
 public:
  ApplicationSigprofAction() {
    if (sigaction(SIGPROF, nullptr, &action_) != 0) return;
    // V8 always uses SA_SIGINFO. During first-start rollback its address
    // might still be unknown, so only capture a handler we can identify.
    captured_ = !(action_.sa_flags & SA_SIGINFO) ||
                (knownV8Handler && action_.sa_sigaction != knownV8Handler &&
                 action_.sa_sigaction != HandleSignal);
  }

  void RestoreAfterStop() const {
    if (!captured_ || state.runningProfilerCount != 0) return;
    struct sigaction current;
    if (sigaction(SIGPROF, nullptr, &current) != 0) return;
    if (UsesHandler(actionBeforeV8Start, knownV8Handler)) {
      // We joined an existing V8 sampler. Only V8 knows which action it saved.
      // Leave a live sampler alone, otherwise keep the action seen at stop.
      if (UsesHandler(current, knownV8Handler) ||
          UsesHandler(current, HandleSignal)) return;
    } else if (!SameHandler(current, actionBeforeV8Start)) {
      // Another owner installed this handler independently of V8's restore.
      return;
    }
    sigaction(SIGPROF, &action_, nullptr);
  }

  void RestoreAfterRestart() const {
    if (!captured_ || state.runningProfilerCount != 1) return;
    // Restore the action observed at restart in case it changed during export.
    // Restoring SIG_DFL here would let the next profiling tick terminate the process.
    if (actionBeforeV8Start.sa_handler == SIG_DFL ||
        UsesHandler(actionBeforeV8Start, knownV8Handler)) return;
    struct sigaction current;
    if (sigaction(SIGPROF, nullptr, &current) == 0 &&
        UsesHandler(current, HandleSignal)) {
      sigaction(SIGPROF, &actionBeforeV8Start, nullptr);
    }
  }

 private:
  struct sigaction action_;
  bool captured_ = false;
};

void DrainStoppedSamplerSignal() {
  // StopProfiling joins V8's sampler and may restore SIG_DFL. A tick sent just
  // before the join can still be pending on this thread. With SIG_DFL, that
  // tick would terminate the process when SIGPROF is unblocked. Leave pending
  // ticks for any active handler.
  struct sigaction current;
  if (sigaction(SIGPROF, nullptr, &current) != 0 ||
      (current.sa_handler != SIG_DFL && current.sa_handler != SIG_IGN)) return;
  const int savedErrno = errno;
#if defined(__APPLE__)
  // Darwin clears pending ticks when the disposition becomes SIG_IGN. Avoid
  // waiting for a tick that another signal disposition change could discard.
  sigset_t pending;
  if (current.sa_handler == SIG_DFL && sigpending(&pending) == 0 &&
      sigismember(&pending, SIGPROF) == 1) {
    struct sigaction ignore{};
    ignore.sa_handler = SIG_IGN;
    sigemptyset(&ignore.sa_mask);
    struct sigaction displaced, installed;
    if (sigaction(SIGPROF, &ignore, &displaced) == 0 &&
        sigaction(SIGPROF, nullptr, &installed) == 0 &&
        installed.sa_handler == SIG_IGN) {
      sigaction(SIGPROF, &displaced, nullptr);
    }
  }
#else
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGPROF);
  timespec timeout{};
  while (sigtimedwait(&set, nullptr, &timeout) == -1 && errno == EINTR) {}
#endif
  errno = savedErrno;
}

v8::CpuProfile *StopV8Profiler(Profiler *profiler,
                               const ApplicationSigprofAction &application) {
  auto *profile = profiler->v8Profiler->StopProfiling(String(profiler->name));
  // V8's last sampler restores the action saved at startup, even if the
  // application installed or removed a handler in the meantime.
  application.RestoreAfterStop();
  DrainStoppedSamplerSignal();
  return profile;
}

void RemoveActive(Profiler *profiler) {
  for (size_t i = 0; i < state.runningProfilerCount; ++i) {
    if (state.runningProfilers[i] == profiler) {
      state.runningProfilers[i] = state.runningProfilers[--state.runningProfilerCount];
      break;
    }
  }
  if (state.runningProfilerCount == 0) {
    state.isolate->RemoveGCPrologueCallback(BeforeGC);
    state.isolate->RemoveGCEpilogueCallback(AfterGC);
    SetGcPhase(state, GcPhase::Inactive);
    RestoreHandler();
  }
}

void ReleaseToken(const v8::WeakCallbackInfo<TokenSlot> &info) {
  BlockSignal blocked;
  auto *slot = info.GetParameter();
  slot->weakToken.Reset();
  // Every ALS frame that can use this slot keeps the token object alive.
  state.freeTokens[state.freeTokenCount++] = static_cast<uint32_t>(slot - state.tokens);
}

template <size_t size>
void CopyContextId(v8::Isolate *isolate, v8::Local<v8::String> value, char *bytes) {
  // The caller checks the length; JavaScript already validated the hex digits.
  // Copy directly into bounded stack buffers without allocating a UTF-8 buffer.
  uint8_t hex[size * 2];
  if (value->IsOneByte()) {
    value->WriteOneByteV2(isolate, 0, sizeof(hex), hex);
  } else {
    // ASCII IDs can still have a two-byte representation (e.g. a substring of
    // Unicode text). Node 24's WriteOneByteV2 requires a one-byte string.
    uint16_t wide[size * 2];
    value->WriteV2(isolate, 0, size * 2, wide);
    for (size_t i = 0; i < size * 2; ++i) hex[i] = static_cast<uint8_t>(wide[i]);
  }
  HexToBinary(reinterpret_cast<const char *>(hex), sizeof(hex),
              reinterpret_cast<uint8_t *>(bytes), size);
}

NAN_METHOD(RegisterContext) {
  if (info.Length() != 3 || !info[0]->IsObject() ||
      !info[1]->IsString() || !info[2]->IsString()) {
    info.GetReturnValue().Set(0);
    return;
  }

  const auto traceId = info[1].As<v8::String>();
  const auto spanId = info[2].As<v8::String>();
  if (traceId->Length() != 32 || spanId->Length() != 16) {
    info.GetReturnValue().Set(0);
    return;
  }

  // Only the isolate thread changes the free list. Fail before string copying
  // when full; the signal handler never changes its contents or this counter.
  if (state.freeTokenCount == 0) {
    ++state.registrationMisses;
    info.GetReturnValue().Set(0);
    return;
  }

  const uint32_t index = state.freeTokens[--state.freeTokenCount];
  TraceContext traceContext;
  CopyContextId<16>(info.GetIsolate(), traceId, traceContext.traceId);
  CopyContextId<8>(info.GetIsolate(), spanId, traceContext.spanId);

  auto token = v8::NumberObject::New(info.GetIsolate(), index).As<v8::Object>();
  BlockSignal blocked;
  auto &slot = state.tokens[index];
  slot.traceContext = traceContext;
  slot.weakToken.Reset(info.GetIsolate(), token);
  slot.weakToken.SetWeak(&slot, ReleaseToken, v8::WeakCallbackType::kParameter);
  info.GetReturnValue().Set(token);
}

NAN_METHOD(SetContextStorage) {
  if (info.Length() != 1 || !info[0]->IsObject()) {
    Nan::ThrowTypeError("Signal sampler: an AsyncLocalStorage instance is required.");
    return;
  }

  BlockSignal blocked;
  // Keep this registry's allocation/initialization out of the default legacy
  // path. It is needed only once signal sampling registers an ALS instance.
  if (!state.tokens) {
    auto *tokens = static_cast<TokenSlot *>(malloc(sizeof(TokenSlot) * kMaxTokens));
    auto *freeTokens = static_cast<uint32_t *>(malloc(sizeof(uint32_t) * kMaxTokens));
    if (!tokens || !freeTokens) {
      free(tokens);
      free(freeTokens);
      Nan::ThrowError("Signal sampler: unable to allocate context registry.");
      return;
    }
    for (uint32_t i = 0; i < kMaxTokens; ++i) {
      // Construct V8 persistent handles without allocating through operator new.
      new (tinystl::placeholder(), tokens + i) TokenSlot();
      freeTokens[i] = static_cast<uint32_t>(kMaxTokens) - i - 1;
    }
    state.tokens = tokens;
    state.freeTokens = freeTokens;
    state.freeTokenCount = kMaxTokens;
  }

  if (!state.storage.IsEmpty()) {
    if (state.storage.Get(info.GetIsolate())->StrictEquals(info[0])) return;
    if (state.runningProfilerCount != 0) {
      Nan::ThrowError("Signal sampler: cannot replace context storage while profiling.");
      return;
    }
    SignalContextReader::Reset();
    state.storage.Reset();
  }

  const char *error = nullptr;
  if (!SignalContextReader::Initialize(info.GetIsolate(), info[0].As<v8::Object>(), &error)) {
    Nan::ThrowError(error);
    return;
  }

  state.storage.Reset(info.GetIsolate(), info[0].As<v8::Object>());
}

NAN_METHOD(ClearContextStorage) {
  BlockSignal blocked;
  if (info.Length() == 1 && !state.storage.IsEmpty() &&
      state.storage.Get(info.GetIsolate())->StrictEquals(info[0])) {
    SignalContextReader::Reset();
    state.storage.Reset();
  }
}

struct Options {
  char name[64];
  int nameLength;
  SamplingSchedule schedule;
  bool filtered;
};

bool ReadOptions(const Nan::FunctionCallbackInfo<v8::Value> &info, Options *out) {
  if (info.Length() < 1 || !info[0]->IsObject()) {
    Nan::ThrowTypeError("Signal sampler: options required.");
    return false;
  }
  auto object = info[0].As<v8::Object>();
  v8::Local<v8::Value> name, interval, collectionInterval, filtered;
  if (!Nan::Get(object, String("name")).ToLocal(&name) ||
      !Nan::Get(object, String("samplingIntervalMicroseconds")).ToLocal(&interval) ||
      !Nan::Get(object, String("collectionIntervalMs")).ToLocal(&collectionInterval) ||
      !Nan::Get(object, String("onlyFilteredStacktraces")).ToLocal(&filtered)) return false;
  if (!name->IsString() || !interval->IsNumber()) {
    Nan::ThrowTypeError("Signal sampler: name and sampling interval required.");
    return false;
  }
  Nan::Utf8String text(name);
  const double micros = interval.As<v8::Number>()->Value();
  if (text.length() < 1 || text.length() > 63 ||
      !(micros >= 1 && micros <= INT32_MAX) || micros != floor(micros)) {
    Nan::ThrowRangeError("Signal sampler: name must be 1-63 bytes and interval a positive 32-bit integer.");
    return false;
  }
  out->nameLength = text.length();
  memcpy(out->name, *text, out->nameLength);
  out->name[out->nameLength] = '\0';
  const double millis = collectionInterval->IsNumber()
      ? collectionInterval.As<v8::Number>()->Value()
      : kDefaultCollectionIntervalMs;
  out->schedule = {static_cast<int>(micros),
                   BufferedCollectionWindowMicros(millis)};
  out->filtered = filtered->IsTrue();
  return true;
}
Profiler *FindHandle(const Nan::FunctionCallbackInfo<v8::Value> &info) {
  if (info.Length() < 1 || !info[0]->IsInt32()) return nullptr;
  const int handle = info[0].As<v8::Int32>()->Value();
  return handle >= 0 && static_cast<size_t>(handle) < state.profilerCount
             ? state.profilers[handle] : nullptr;
}

// Called only at handle creation or reconfiguration with SIGPROF blocked.
// Every registered handle can start without another allocation, and every
// active handle receives signals from all running V8 profilers.
bool ReserveSignalBuffers(Profiler *changed, SamplingSchedule next) {
  struct Reservation {
    Profiler *profiler;
    SamplingSchedule schedule;
  };
  Reservation plans[kMaxProfilers];
  size_t count = 0;
  auto include = [&](Profiler *profiler, SamplingSchedule schedule) {
    // A pending configuration takes effect at the next start. Cover both
    // schedules if another handle starts before this window finishes.
    if (profiler->running) {
      const auto &active = profiler->activeSchedule;
      if (active.intervalMicros < schedule.intervalMicros)
        schedule.intervalMicros = active.intervalMicros;
      if (active.bufferedWindowMicros > schedule.bufferedWindowMicros)
        schedule.bufferedWindowMicros = active.bufferedWindowMicros;
    }
    plans[count++] = {profiler, schedule};
  };
  include(changed, next);
  for (size_t i = 0; i < state.profilerCount; ++i) {
    auto *peer = state.profilers[i];
    if (peer != changed) include(peer, peer->schedule);
  }

  for (size_t i = 0; i < count; ++i) {
    auto *profiler = plans[i].profiler;
    uint64_t ticks = 0;
    for (size_t j = 0; j < count; ++j) {
      ticks += ExpectedTicks(plans[i].schedule.bufferedWindowMicros,
                             plans[j].schedule.intervalMicros);
    }
    const size_t capacity = BoundedSampleCount(ticks, kMaxSignalRecords);
    if (capacity <= profiler->contextCapacity) continue;
    auto *samples = static_cast<SignalSample *>(
        realloc(profiler->samples, capacity * sizeof(SignalSample)));
    if (!samples) return false;
    profiler->samples = samples;
    profiler->contextCapacity = capacity;
  }
  return true;
}

int GetOrCreate(const Options &options, bool allowRunningUpdate) {
  size_t handle = 0;
  for (; handle < state.profilerCount; ++handle) {
    auto *profiler = state.profilers[handle];
    if (profiler->nameLength == options.nameLength &&
        memcmp(profiler->name, options.name, options.nameLength) == 0) break;
  }
  if (handle == kMaxProfilers) {
    char message[96];
    snprintf(message, sizeof(message),
             "Signal sampler supports at most %zu named profilers. Reuse an existing name.",
             kMaxProfilers);
    Nan::ThrowRangeError(message);
    return -1;
  }
  const bool isNew = handle == state.profilerCount;
  auto *profiler = state.profilers[handle];
  if (isNew) {
    profiler = static_cast<Profiler *>(calloc(1, sizeof(Profiler)));
    if (!profiler) {
      Nan::ThrowError("Signal sampler: unable to allocate profiler.");
      return -1;
    }
    profiler->filters = TraceIdSet::Create();
    if (!profiler->filters) {
      free(profiler);
      Nan::ThrowError("Signal sampler: unable to allocate trace filters.");
      return -1;
    }
  } else if (profiler->running && !allowRunningUpdate) {
    Nan::ThrowError("Signal sampler: profiler already running.");
    return -1;
  }
  if (!ReserveSignalBuffers(profiler, options.schedule)) {
    // Completed peer reservations only grew their buffers. Their existing
    // records and schedules remain valid if a later reservation fails.
    if (isNew) {
      TraceIdSet::Destroy(profiler->filters);
      free(profiler->samples);
      free(profiler);
    }
    Nan::ThrowError("Signal sampler: unable to allocate profiler buffers.");
    return -1;
  }
  if (isNew) {
    memcpy(profiler->name, options.name, options.nameLength + 1);
    profiler->nameLength = options.nameLength;
    state.profilers[state.profilerCount++] = profiler;
  }
  profiler->schedule = options.schedule;
  profiler->filtered = options.filtered;
  return static_cast<int>(handle);
}

bool Start(Profiler *profiler) {
  if (!SignalContextReader::IsInitialized()) {
    Nan::ThrowError("Signal sampler: configure AsyncLocalStorage before starting.");
    return false;
  }
#if defined(__APPLE__)
  // Initialize the conversion outside the handler before publishing it to V8.
  if (!sampleTimebase.denom &&
      (mach_timebase_info(&sampleTimebase) != KERN_SUCCESS ||
       !sampleTimebase.denom)) {
    Nan::ThrowError("Signal sampler: unable to initialize the Mach timebase.");
    return false;
  }
#endif
  const int64_t started = HrTime();

  if (!profiler->v8Profiler) {
    profiler->v8Profiler = v8::CpuProfiler::New(
        state.isolate, v8::kDebugNaming, v8::kEagerLogging);
  }

  const auto schedule = profiler->schedule;
  profiler->v8Profiler->SetSamplingInterval(schedule.intervalMicros);
  profiler->contextCount = 0;
  profiler->dropped = 0;
  profiler->registrationMissesAtStart = state.registrationMisses;
  profiler->activeFiltered = profiler->filtered;
  profiler->startTime = MonotonicMicros();
  if (profiler->startTime == 0) {
    Nan::ThrowError("Signal sampler: unable to read the V8 sample clock.");
    return false;
  }
  profiler->wallStartTime = MicroSecondsSinceEpoch() * 1000;
  // V8 can also emit non-periodic samples at startup and on deoptimization.
  constexpr uint64_t kExtraV8Samples = 64;
  const uint64_t expectedTicks =
      ExpectedTicks(schedule.bufferedWindowMicros, schedule.intervalMicros);
  static_assert(kMaxSignalRecords < v8::CpuProfilingOptions::kNoSampleLimit,
                "SIGPROF sample limit must fit V8's finite sample-count range");
  const uint64_t sampleLimit =
      BoundedSampleCount(expectedTicks + kExtraV8Samples, kMaxSignalRecords);
  if (state.runningProfilerCount == 0 &&
      sigaction(SIGPROF, nullptr, &actionBeforeV8Start) != 0) {
    Nan::ThrowError("Signal sampler: unable to determine how SIGPROF is handled.");
    return false;
  }
  auto status = profiler->v8Profiler->StartProfiling(
      String(profiler->name), v8::kLeafNodeLineNumbers, true,
      static_cast<unsigned>(sampleLimit));
  if (status != v8::CpuProfilingStatus::kStarted) {
    Nan::ThrowError("Signal sampler: V8 could not start profiling.");
    return false;
  }
  profiler->startupEndMicros = MonotonicMicros();
  if (profiler->startupEndMicros == 0 || !InstallHandler()) {
    auto *profile = StopV8Profiler(profiler, ApplicationSigprofAction());
    if (profile) profile->Delete();
    Nan::ThrowError(profiler->startupEndMicros == 0
        ? "Signal sampler: unable to read the V8 sample clock."
        : "Signal sampler: unable to chain V8's SIGPROF handler.");
    return false;
  }
  profiler->activeSchedule = schedule;
  profiler->running = true;
  state.runningProfilers[state.runningProfilerCount++] = profiler;
  if (state.runningProfilerCount == 1) {
    state.isolate->AddGCPrologueCallback(BeforeGC);
    state.isolate->AddGCEpilogueCallback(AfterGC);
  }
  profiler->startDuration = HrTime() - started;
  return true;
}

NAN_METHOD(GetOrCreateProfiler) {
  Options options;
  if (!ReadOptions(info, &options)) return;
  BlockSignal blocked;
  info.GetReturnValue().Set(GetOrCreate(options, true));
}

NAN_METHOD(GetSamplingInterval) {
  const auto *profiler = FindHandle(info);
  if (profiler) {
    const auto &schedule =
        profiler->running ? profiler->activeSchedule : profiler->schedule;
    info.GetReturnValue().Set(schedule.intervalMicros);
  }
}

NAN_METHOD(GetDroppedSamples) {
  BlockSignal blocked;
  const auto *profiler = FindHandle(info);
  if (profiler && profiler->running) {
    info.GetReturnValue().Set(static_cast<double>(profiler->dropped));
  }
}

NAN_METHOD(StartProfiler) {
  Options options;
  if (!ReadOptions(info, &options)) return;
  BlockSignal blocked;
  const int handle = GetOrCreate(options, false);
  if (handle >= 0 && Start(state.profilers[handle])) info.GetReturnValue().Set(handle);
}

NAN_METHOD(StartCpuProfiler) {
  BlockSignal blocked;
  auto *profiler = FindHandle(info);
  info.GetReturnValue().Set(profiler && !profiler->running && Start(profiler));
}

v8::Local<v8::String> CopyString(v8::Local<v8::String> value, const char *fallback) {
  if (value.IsEmpty() || value->Length() == 0) return String(fallback);
  char bytes[kMaxStringBytes];
  const size_t length = value->WriteUtf8V2(state.isolate, bytes, sizeof(bytes),
      v8::String::WriteFlags::kReplaceInvalidUtf8);
  return Nan::New(bytes, static_cast<int>(length)).ToLocalChecked();
}
v8::Local<v8::Array> Frame(const v8::CpuProfileNode *node) {
  auto frame = Nan::New<v8::Array>(4);
  SetIndex(frame, 0, CopyString(node->GetScriptResourceName(), "unknown"));
  SetIndex(frame, 1, CopyString(node->GetFunctionName(), "anonymous"));
  const int line = node->GetLineNumber();
  const int column = node->GetColumnNumber();
  SetIndex(frame, 2, Nan::New(line > 0 ? line : 0));
  SetIndex(frame, 3, Nan::New(column > 0 ? column : 0));
  return frame;
}

v8::Local<v8::String> Timestamp(int64_t value) {
  char buffer[24];
  const size_t length = modp_litoa10(value, buffer);
  return Nan::New(buffer, static_cast<int>(length)).ToLocalChecked();
}

SignalSample *FindSample(Profiler *profiler, int64_t timestamp) {
  size_t first = 0;
  size_t last = profiler->contextCount;
  while (first < last) {
    const size_t middle = first + (last - first) / 2;
    if (profiler->samples[middle].to < timestamp) first = middle + 1;
    else last = middle;
  }
  return profiler->samples + first;
}

v8::Local<v8::Object> Convert(Profiler *profiler, v8::CpuProfile *profile,
                              int64_t stopDuration) {
  const int64_t started = HrTime();
  auto result = Nan::New<v8::Object>();
  auto traces = Nan::New<v8::Array>();
  CpuProfileStackCache stacks(state.isolate, Frame, kMaxStackFrames);
  uint32_t output = 0;
  uint64_t unmatched = 0;
  for (int i = 0; i < profile->GetSamplesCount(); ++i) {
    const int64_t time = profile->GetSampleTimestamp(i);

    // Context records are monotonic, but V8 can emit profiling samples out of timestamp order.
    auto *end = profiler->samples + profiler->contextCount;
    auto *match = FindSample(profiler, time);

    const bool matched = match != end && match->from <= time &&
        (match + 1 == end || (match + 1)->from > time);

    if (!matched) {
      // StartProfiling captures its caller while SIGPROF is blocked. A real
      // signal can share the cutoff microsecond and has its own match.
      if (time <= profiler->startupEndMicros) continue;
      ++unmatched;
    }

    const bool attachTraceContext =
        matched && match->hasContext && match->selected;
    if (profiler->activeFiltered && !attachTraceContext) continue;

    v8::HandleScope sampleScope(state.isolate);
    auto trace = Nan::New<v8::Object>();
    Set(trace, "timestamp", Timestamp(profiler->wallStartTime +
        (time - profiler->startTime) * 1000));
    Set(trace, "stacktrace", stacks.Get(profile->GetSample(i)));
    if (attachTraceContext) {
      const auto &traceContext = match->traceContext;
      Set(trace, "traceId",
          Nan::CopyBuffer(traceContext.traceId, sizeof(traceContext.traceId))
              .ToLocalChecked());
      Set(trace, "spanId",
          Nan::CopyBuffer(traceContext.spanId, sizeof(traceContext.spanId))
              .ToLocalChecked());
    }
    SetIndex(traces, output++, trace);
  }
  Set(result, "startTimeNanos", Timestamp(profiler->wallStartTime));
  Set(result, "samplingIntervalMicroseconds",
      Nan::New(profiler->activeSchedule.intervalMicros));
  Set(result, "stacktraces", traces);
  Set(result, "droppedSamples", Nan::New(static_cast<double>(profiler->dropped)));
  Set(result, "contextMisses", Nan::New(static_cast<double>(unmatched +
      state.registrationMisses - profiler->registrationMissesAtStart)));
  Set(result, "profilerStartDuration", Nan::New(static_cast<double>(profiler->startDuration)));
  Set(result, "profilerStopDuration", Nan::New(static_cast<double>(stopDuration)));
  Set(result, "profilerProcessingStepDuration", Nan::New(static_cast<double>(HrTime() - started)));
  return result;
}

// The caller keeps SIGPROF blocked through finishing and any subsequent restart.
v8::Local<v8::Value> Finish(Profiler *profiler,
                             const ApplicationSigprofAction &application) {
  if (!profiler || !profiler->running) {
    return Nan::Null();
  }
  // Export uses only own data properties, but suppress captures and keep the
  // active list stable even if V8 invokes native GC/finalization callbacks.
  const bool wasBusy = state.busy;
  state.busy = true;
  profiler->running = false;
  RemoveActive(profiler);
  const int64_t started = HrTime();
  auto *profile = StopV8Profiler(profiler, application);
  const int64_t stopDuration = HrTime() - started;
  if (!profile) {
    state.busy = wasBusy;
    return Nan::Null();
  }
  auto result = Convert(profiler, profile, stopDuration);
  profile->Delete();
  state.busy = wasBusy;
  return result;
}

NAN_METHOD(Collect) {
  BlockSignal blocked;
  auto *profiler = FindHandle(info);
  const ApplicationSigprofAction application;
  auto result = Finish(profiler, application);
  if (!result->IsNull()) {
    if (!Start(profiler)) return;
    application.RestoreAfterRestart();
  }
  info.GetReturnValue().Set(result);
}

NAN_METHOD(Stop) {
  BlockSignal blocked;
  info.GetReturnValue().Set(
      Finish(FindHandle(info), ApplicationSigprofAction()));
}

NAN_METHOD(AddFilter) {
  auto *profiler = FindHandle(info);
  TraceIdSet::Id id;
  if (!profiler || !TraceIdSet::ReadIdArgument(info, &id)) {
    info.GetReturnValue().Set(false);
    return;
  }
  BlockSignal blocked;
  info.GetReturnValue().Set(TraceIdSet::Add(profiler->filters, id));
}
NAN_METHOD(RemoveFilter) {
  auto *profiler = FindHandle(info);
  TraceIdSet::Id id;
  if (profiler && TraceIdSet::ReadIdArgument(info, &id)) {
    BlockSignal blocked;
    TraceIdSet::Remove(profiler->filters, id);
  }
}

void Cleanup(void *) {
  BlockSignal blocked;
  v8::HandleScope handles(state.isolate);
  state.busy = true;
  for (size_t i = 0; i < state.profilerCount; ++i) {
    auto *profiler = state.profilers[i];
    if (profiler->v8Profiler) {
      if (profiler->running) {
        const ApplicationSigprofAction application;
        RemoveActive(profiler);
        auto *profile = StopV8Profiler(profiler, application);
        if (profile) profile->Delete();
      }
      profiler->v8Profiler->Dispose();
    }
    TraceIdSet::Destroy(profiler->filters);
    free(profiler->samples);
    free(profiler);
    state.profilers[i] = nullptr;
  }
  SignalContextReader::Reset();
  state.storage.Reset();
  if (state.tokens) {
    for (size_t i = 0; i < kMaxTokens; ++i) {
      state.tokens[i].~TokenSlot();
    }
  }
  free(state.tokens);
  free(state.freeTokens);
  state.tokens = nullptr;
  state.freeTokens = nullptr;
  state.freeTokenCount = 0;
  state.profilerCount = 0;
}
#else
NAN_METHOD(Unsupported) {
  Nan::ThrowError("Signal sampling supports little-endian Linux or macOS x64/ARM64 Node 24 / V8 13 and Node 25-26 / V8 14 with uncompressed pointers, no V8 sandbox, and no V8 map packing only.");
}
#define RegisterContext Unsupported
#define SetContextStorage Unsupported
#define ClearContextStorage Unsupported
#define GetOrCreateProfiler Unsupported
#define GetSamplingInterval Unsupported
#define GetDroppedSamples Unsupported
#define StartProfiler Unsupported
#define StartCpuProfiler Unsupported
#define Collect Unsupported
#define Stop Unsupported
#define RemoveFilter Unsupported
NAN_METHOD(AddFilter) { info.GetReturnValue().Set(false); }
#endif

NAN_METHOD(IsSupported) {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  info.GetReturnValue().Set(true);
#else
  info.GetReturnValue().Set(false);
#endif
}

NAN_METHOD(Noop) {}
void Method(v8::Local<v8::Object> object, const char *name, Nan::FunctionCallback callback) {
  Set(object, name, Nan::GetFunction(Nan::New<v8::FunctionTemplate>(callback)).ToLocalChecked());
}
} // namespace

void Initialize(v8::Local<v8::Object> target) {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  if (!state.initialized) {
    state.isolate = v8::Isolate::GetCurrent();
    state.initialized = true;
    node::AddEnvironmentCleanupHook(state.isolate, Cleanup, nullptr);
  }
#endif
  auto sampler = Nan::New<v8::Object>();
  Method(sampler, "isSupported", IsSupported);
  Method(sampler, "setContextStorage", SetContextStorage);
  Method(sampler, "clearContextStorage", ClearContextStorage);
  Method(sampler, "registerContext", RegisterContext);
  Method(sampler, "getOrCreateCpuProfiler", GetOrCreateProfiler);
  Method(sampler, "getSamplingIntervalMicroseconds", GetSamplingInterval);
  Method(sampler, "getDroppedSamples", GetDroppedSamples);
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
  Set(target, "signalSampling", sampler);
}
} // namespace SignalSampling
} // namespace Splunk
