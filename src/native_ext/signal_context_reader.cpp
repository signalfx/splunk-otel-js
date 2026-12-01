/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "signal_context_reader.h"
#include "signal_sampling_compat.h"
#include <stddef.h>

namespace Splunk {
namespace SignalContextReader {
namespace {

#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED

using Address = v8::internal::Address;
using Internals = v8::internal::Internals;
using ValueHelper = v8::internal::ValueHelper;
using ExecutionScope = v8::Isolate::DisallowJavascriptExecutionScope;

static_assert(sizeof(void *) == 8 && sizeof(Address) == 8,
              "Signal reader requires 64-bit pointers and slots");
static_assert(V8_TARGET_LITTLE_ENDIAN,
              "Signal reader requires a little-endian V8 build");
static_assert(Internals::kJSObjectHeaderSize == 3 * sizeof(Address),
              "Signal reader requires a three-slot JSObject header");
static_assert(Internals::kFixedArrayHeaderSize == 2 * sizeof(Address),
              "Signal reader requires a two-slot FixedArray header");
static_assert(v8::internal::kSmiValueSize == 32,
              "Signal reader requires 32-bit Smis in 64-bit slots");

// Layout from V8's js-collection.tq and ordered-hash-table.h in Node 24.15.0,
// 25.0.0, 25.9.0, and 26.0.0. The addon headers omit ORDERED_HASH_MAP_TYPE,
// so the test checks its value against V8's --trace-gc-object-stats output.
constexpr int kOrderedHashMapInstanceType = 212;
constexpr size_t kMapTableSlot = 3;
constexpr size_t kArrayLengthSlot = 1;
constexpr size_t kElementCountSlot = 2;
constexpr size_t kDeletedCountSlot = 3;
constexpr size_t kBucketCountSlot = 4;
constexpr size_t kBucketTableSlot = 5;
constexpr int kTableMetadataSlots = 3; // live, deleted, and bucket counts
constexpr int kEntrySlots = 3;
constexpr int kMaxBuckets = 65536;
constexpr int kMaxChainSteps = 512;

v8::Isolate *registeredIsolate = nullptr;
v8::Global<v8::Object> registeredStorage;
int storageHash = 0;
int mapInstanceType = -1;
int wrapperInstanceType = -1;
uint32_t initialized = 0;

Address Slot(Address object, size_t slot) noexcept {
  // Strip the heap tag and read the aligned slot once.
  return reinterpret_cast<const volatile Address *>(
      object - v8::internal::kHeapObjectTag)[slot];
}

bool IsPowerOfTwo(int value) noexcept {
  return value > 0 && (value & (value - 1)) == 0;
}

// Requires a positive power-of-two bucket count.
int HashToBucket(int hash, int bucketCount) noexcept {
  return hash & (bucketCount - 1);
}

bool IsSmi(Address value) noexcept {
  // In this layout, the signed Smi value occupies the high 32 bits.
  return (value & UINT32_MAX) == 0;
}

bool IsHeapPointer(Address value) noexcept {
  return Internals::HasHeapObjectTag(value) &&
         ((value - v8::internal::kHeapObjectTag) & (sizeof(Address) - 1)) == 0;
}

Address CurrentAsyncContextFrameAddress() noexcept {
  auto *slot = reinterpret_cast<const volatile Address *>(
      reinterpret_cast<uintptr_t>(registeredIsolate) +
      Internals::kContinuationPreservedEmbedderDataOffset);
  return *slot;
}

Address StorageAddress() noexcept {
  // GC updates the persistent handle when storage moves. Reading its slot
  // avoids creating a Local handle in SIGPROF.
  return ValueHelper::ValueAsAddress(
      ValueHelper::HandleAsValue(registeredStorage));
}

v8::Local<v8::Value> CurrentAsyncContextFrameHandle(v8::Isolate *isolate) {
#if NODE_MAJOR_VERSION == 25 || NODE_MAJOR_VERSION == 26
  // The V2 API can return embedder data other than a JavaScript value.
  auto data = isolate->GetContinuationPreservedEmbedderDataV2();
  if (data.IsEmpty() || !data->IsValue()) {
    return {};
  }
  return data.As<v8::Value>();
#else
  return isolate->GetContinuationPreservedEmbedderData();
#endif
}

// Read frame.get(storage) directly because Map::Get enters a V8 builtin.
//
//   JSMap[3] --> OrderedHashMap slots
//                0            object shape
//                1            array length, excluding slots 0 and 1
//                2, 3, 4      live count, deleted count, bucket count B
//                5 + b        head of bucket b
//                5 + B + 3*i  entry i [ALS key, value, next index]
//
//   storageHash & (B - 1) --> bucket head --> entry --> next entry --> -1
//
// Capacity is 2*B entries. Bucket heads and links are Smi entry indices.
Address Lookup(Address frame, Address storage) noexcept {
  if (!IsHeapPointer(frame) ||
      Internals::GetInstanceType(frame) != mapInstanceType) {
    return 0;
  }

  const Address table = Slot(frame, kMapTableSlot);
  if (!IsHeapPointer(table) ||
      Internals::GetInstanceType(table) != kOrderedHashMapInstanceType) {
    return 0;
  }

  const Address lengthSlot = Slot(table, kArrayLengthSlot);
  if (!IsSmi(lengthSlot)) {
    return 0;
  }
  const int length = Internals::SmiValue(lengthSlot);
  if (length < kTableMetadataSlots) {
    return 0;
  }

  const Address elementsSlot = Slot(table, kElementCountSlot);
  const Address deletedSlot = Slot(table, kDeletedCountSlot);
  const Address bucketsSlot = Slot(table, kBucketCountSlot);

  if (!IsSmi(elementsSlot) || !IsSmi(deletedSlot) || !IsSmi(bucketsSlot)) {
    // An obsolete table stores its replacement in the live-count slot.
    return 0;
  }

  const int elements = Internals::SmiValue(elementsSlot);
  const int deleted = Internals::SmiValue(deletedSlot);
  const int buckets = Internals::SmiValue(bucketsSlot);

  if (!IsPowerOfTwo(buckets) || buckets > kMaxBuckets) {
    return 0;
  }

  if (elements < 0 || deleted < 0) {
    return 0;
  }

  const int capacity = buckets * 2;
  if (elements > capacity || deleted > capacity - elements) {
    return 0;
  }

  const int expectedLength =
      kTableMetadataSlots + buckets + kEntrySlots * capacity;
  if (length != expectedLength) {
    return 0;
  }

  const int entries = elements + deleted;
  const int bucket = HashToBucket(storageHash, buckets);
  Address entrySlot = Slot(table, kBucketTableSlot + bucket);

  for (int step = 0; step < kMaxChainSteps; ++step) {
    if (!IsSmi(entrySlot)) {
      return 0;
    }

    const int entry = Internals::SmiValue(entrySlot);
    if (entry < 0 || entry >= entries) {
      return 0;
    }

    const size_t offset =
        kBucketTableSlot + buckets + static_cast<size_t>(entry) * kEntrySlots;

    if (Slot(table, offset) == storage) {
      return Slot(table, offset + 1);
    }

    entrySlot = Slot(table, offset + 2);
  }

  return 0;
}

Token DecodeToken(Address value) noexcept {
  if (!IsHeapPointer(value) ||
      Internals::GetInstanceType(value) != wrapperInstanceType) return {};
  // JSPrimitiveWrapper::value follows the JSObject header. Number tokens
  // store their immutable slot index here as a Smi.
  const Address index =
      Slot(value, Internals::kJSObjectHeaderSize / sizeof(Address));
  if (!IsSmi(index)) return {};
  return {value, static_cast<uint32_t>(Internals::SmiValue(index))};
}

Token CurrentToken() noexcept {
  return DecodeToken(Lookup(CurrentAsyncContextFrameAddress(), StorageAddress()));
}

// Heap::CollectGarbage holds DisallowJavascriptExecution across the entire
// collection, including collections nested in another embedder's GC callback.
// On the supported V8 versions CRASH_ON_FAILURE only saves, clears and restores
// an isolate flag. The interrupted thread owns the isolate throughout.
bool JavascriptExecutionAllowed(v8::Isolate *isolate) noexcept {
  ExecutionScope scope(isolate, ExecutionScope::CRASH_ON_FAILURE);
  // v8-isolate.h keeps the saved flag private. Verify this layout at startup
  // with JS execution both allowed and disallowed before using it in SIGPROF.
  struct Layout {
    v8::Isolate *isolate;
    ExecutionScope::OnFailure onFailure;
    bool wasExecutionAllowed;
  };
  static_assert(sizeof(Layout) == sizeof(ExecutionScope),
                "Unexpected V8 execution scope layout");
  const auto *bytes = reinterpret_cast<const unsigned char *>(&scope);
  return bytes[offsetof(Layout, wasExecutionAllowed)] == 1;
}
#endif

bool Fail(const char **error, const char *message) {
  if (error != nullptr) {
    *error = message;
  }
  return false;
}
} // namespace

bool IsSupported() noexcept { return SPLUNK_SIGNAL_SAMPLING_SUPPORTED; }

bool IsInitialized() noexcept {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  return __atomic_load_n(&initialized, __ATOMIC_ACQUIRE) != 0;
#else
  return false;
#endif
}

bool Initialize(v8::Isolate *isolate, v8::Local<v8::Object> storage,
                const char **error) {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  if (IsInitialized()) {
    return Fail(error, "Signal sampling already has a registered context storage");
  }

  if (!isolate->InContext()) {
    return Fail(error, "Signal sampling requires an active Node ALS frame");
  }

  // Sanity check the wasExecutionAllowed flag, so we don't run into problems at collect time.
  const bool executionAllowed = JavascriptExecutionAllowed(isolate);
  {
    ExecutionScope noJs(isolate, ExecutionScope::CRASH_ON_FAILURE);
    if (!executionAllowed || JavascriptExecutionAllowed(isolate)) {
      return Fail(error, "V8 execution scope layout validation failed for signal sampling");
    }
  }

  auto frame = CurrentAsyncContextFrameHandle(isolate);
  if (frame.IsEmpty() || !frame->IsMap()) {
    return Fail(error, "Signal sampling requires Node AsyncContextFrame propagation");
  }

  v8::Local<v8::Value> token;
  if (!frame.As<v8::Map>()->Get(isolate->GetCurrentContext(), storage).ToLocal(&token) ||
      !token->IsInt32() || token.As<v8::Int32>()->Value() <= 0) {
    return Fail(error, "Signal context reader init: sentinel not found");
  }

  const uint32_t expectedToken = token.As<v8::Int32>()->Value();
  auto probe = v8::NumberObject::New(isolate, expectedToken);

  storageHash = storage->GetIdentityHash();
  registeredStorage.Reset(isolate, storage);
  registeredIsolate = isolate;

  const Address frameAddress = ValueHelper::ValueAsAddress(*frame);
  const Address probeAddress = ValueHelper::ValueAsAddress(*probe);
  mapInstanceType = Internals::GetInstanceType(frameAddress);
  wrapperInstanceType = Internals::GetInstanceType(probeAddress);
  if (CurrentAsyncContextFrameAddress() != frameAddress ||
      Lookup(frameAddress, StorageAddress()) != ValueHelper::ValueAsAddress(*token) ||
      DecodeToken(probeAddress).index != expectedToken) {
    Reset();
    return Fail(error, "V8 ALS layout validation failed for signal sampling");
  }
  __atomic_store_n(&initialized, 1, __ATOMIC_RELEASE);
  return true;
#else
  return Fail(error, "Signal sampling not supported on this platform.");
#endif
}

bool OwnsRegisteredIsolate() noexcept {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  // A native callback can exit this isolate or release its lock.
  return IsInitialized() && registeredIsolate->IsCurrent() &&
         v8::Locker::IsLocked(registeredIsolate);
#else
  return false;
#endif
}

Token ReadAtGCStart() noexcept {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  if (OwnsRegisteredIsolate()) return CurrentToken();
#endif
  return {};
}

Token ReadSignalSafe() noexcept {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  if (!OwnsRegisteredIsolate() || !JavascriptExecutionAllowed(registeredIsolate)) {
    return {};
  }
  __atomic_signal_fence(__ATOMIC_ACQUIRE);
  return CurrentToken();
#else
  return {};
#endif
}

void Reset() {
#if SPLUNK_SIGNAL_SAMPLING_SUPPORTED
  __atomic_store_n(&initialized, 0, __ATOMIC_RELEASE);
  registeredStorage.Reset();
  registeredIsolate = nullptr;
#endif
}

} // namespace SignalContextReader
} // namespace Splunk
