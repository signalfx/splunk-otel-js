/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef SPLUNK_SIGNAL_SAMPLING_COMPAT_H
#define SPLUNK_SIGNAL_SAMPLING_COMPAT_H

#include <node_version.h>
#include <stdint.h>
#include <v8-version.h>

#if defined(__APPLE__)
#include <TargetConditionals.h>
#endif

#if defined(__linux__) &&                                                  \
    (defined(__x86_64__) ||                                                \
    (defined(__aarch64__) && defined(__AARCH64EL__))) &&                   \
    (defined(__GNUC__) || defined(__clang__))
#if defined(V8_COMPRESS_POINTERS)
#error "Unexpected V8_COMPRESS_POINTERS on Linux x64/ARM64."
#endif
#if defined(V8_ENABLE_SANDBOX)
#error "Unexpected V8_ENABLE_SANDBOX on Linux x64/ARM64."
#endif
#if defined(V8_MAP_PACKING)
#error "Unexpected V8_MAP_PACKING on Linux x64/ARM64."
#endif
#endif

#if (defined(__linux__) || (defined(__APPLE__) && TARGET_OS_OSX)) &&         \
    (defined(__x86_64__) || (defined(__aarch64__) && defined(__AARCH64EL__))) && \
    (defined(__GNUC__) || defined(__clang__)) &&                           \
    !defined(V8_COMPRESS_POINTERS) && !defined(V8_ENABLE_SANDBOX) &&          \
    !defined(V8_MAP_PACKING) &&                                            \
    ((NODE_MAJOR_VERSION == 24 && V8_MAJOR_VERSION == 13) ||                \
     ((NODE_MAJOR_VERSION == 25 || NODE_MAJOR_VERSION == 26) &&              \
      V8_MAJOR_VERSION == 14))
#define SPLUNK_SIGNAL_SAMPLING_SUPPORTED 1
#else
#define SPLUNK_SIGNAL_SAMPLING_SUPPORTED 0
#endif

#endif
