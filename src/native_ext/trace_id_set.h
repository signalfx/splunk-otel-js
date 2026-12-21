/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#pragma once

#include "khash.h"
#include "util/hex.h"
#define XXH_INLINE_ALL
#include "xxhash/xxhash.h"
#include <nan.h>
#include <string.h>

namespace Splunk {
namespace TraceIdSet {

struct Id {
  char bytes[16];
};

static inline bool ParseId(const char *hex, size_t length, Id *id) {
  return length == 2 * sizeof(id->bytes) &&
         HexToBinary(hex, length, reinterpret_cast<uint8_t *>(id->bytes),
                     sizeof(id->bytes));
}

// The native filter methods take (profiler handle, hex trace ID).
static inline bool ReadIdArgument(
    const Nan::FunctionCallbackInfo<v8::Value> &info, Id *id) {
  if (info.Length() < 2 || !info[1]->IsString() ||
      info[1].As<v8::String>()->Length() != 2 * sizeof(id->bytes)) {
    return false;
  }
  Nan::Utf8String hex(info[1]);
  return ParseId(*hex, hex.length(), id);
}

static inline khint_t Hash(Id id) noexcept {
  return static_cast<khint_t>(XXH3_64bits(id.bytes, sizeof(id.bytes)));
}

static inline bool Equal(Id first, Id second) noexcept {
  return memcmp(first.bytes, second.bytes, sizeof(first.bytes)) == 0;
}

KHASH_INIT(TraceIdSet, Id, char, 0, Hash, Equal);
using Table = khash_t(TraceIdSet);
constexpr khint_t kMaxFilters = 65536;

static inline Table *Create() { return kh_init(TraceIdSet); }

static inline void Destroy(Table *set) { kh_destroy(TraceIdSet, set); }

static inline bool IsEmpty(const Table *set) noexcept {
  return kh_size(set) == 0;
}

// SIGPROF uses this read-only lookup on a table whose mutations block the signal.
static inline bool Contains(const Table *set, const char *bytes) noexcept {
  if (IsEmpty(set)) return false;
  Id id;
  memcpy(id.bytes, bytes, sizeof(id.bytes));
  return kh_get(TraceIdSet, set, id) != kh_end(set);
}

static inline bool Add(Table *set, Id id) {
  if (Equal(id, Id{})) return false;
  if (Contains(set, id.bytes)) return true;
  if (kh_size(set) >= kMaxFilters) return false;
  int result;
  kh_put(TraceIdSet, set, id, &result);
  return result >= 0;
}

static inline void Remove(Table *set, Id id) {
  const khiter_t entry = kh_get(TraceIdSet, set, id);
  kh_del(TraceIdSet, set, entry);
}

} // namespace TraceIdSet
} // namespace Splunk
