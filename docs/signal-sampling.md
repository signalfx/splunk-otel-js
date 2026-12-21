# SIGPROF CPU profiling

The `signal` sampler correlates V8 CPU stacks on the main Node.js thread with
the active OpenTelemetry span. V8 can sample synchronous native work such as
`crypto.pbkdf2Sync()` while it runs. The stack may show the native binding
and its JavaScript callers.

## Applications that use SIGPROF

On Linux and macOS, the `SIGPROF` handler is shared by the entire process. If an
application adds a listener with `process.on('SIGPROF', handler)` while the
`signal` sampler is running, the listener can receive V8’s sampling ticks and
the profiler can miss stacks. Removing the last listener can restore the
default `SIGPROF` action. **V8’s next sampling tick can then terminate the
Node.js process.** A `process.once('SIGPROF', handler)` listener removes itself
when it fires, so this can happen before the first profile collection.

If your application or a dependency handles `SIGPROF` in JavaScript or native
code, set `SPLUNK_PROFILER_CONTEXT_SAMPLER=v8_interrupt` before starting
Node.js 24 or later. Both continuous profiling and trace snapshots will use
V8 interrupts. On earlier supported Node.js versions, the `compatibility`
sampler also uses `SIGPROF`. Keep CPU profiling and trace snapshots disabled
on those versions if your application needs the signal. [Interrupt sampler](context-sampling.md)

## Enable profiling

Enable continuous CPU profiling with the distro preload.

```sh
SPLUNK_PROFILER_ENABLED=true node --require @splunk/otel/instrument app.js
```

Trace snapshots use `SPLUNK_SNAPSHOT_PROFILER_ENABLED=true`. Both features use
the same sampler. For programmatic setup, start tracing and profiling together
with `start()` so the profiler can register its context manager first.

## Minimum Node.js version

`signal` and `v8_interrupt` require Node.js 24 or later with its default
`AsyncContextFrame`. With `--no-async-context-frame`, the SDK logs a
registration error and skips profiling.

| Default sampler | Runtime |
| --- | --- |
| `signal` | Eligible macOS and Linux x64 or little-endian ARM64 builds on Node.js 24 with V8 13 or Node.js 25–26 with V8 14. Linux supports glibc and musl. |
| `v8_interrupt` | Other Node.js 24+ runtimes, including Windows. Captures JavaScript stacks when V8 services an interrupt. |
| `compatibility` | Supported Node.js versions below 24, even with experimental async context frames enabled. Matches V8 stacks to span activations recorded through `async_hooks`. |

SIGPROF reads V8’s private map and boxed-number layouts and requires pointer
compression, V8 sandboxing, and map packing to be disabled. Set `SPLUNK_PROFILER_CONTEXT_SAMPLER`
at startup to override the default (values are case-insensitive). If the platform
or V8 build flags rule out `signal`, the SDK logs the reason and uses the fallback
even for an explicit override.
[Selection logic](../src/profiling/index.ts) · [Interrupt sampler](context-sampling.md)

## How a stack gets its span

1. `SigprofProfilingContextManager` uses `AsyncLocalStorage` to propagate a token
   for the active trace and span IDs across asynchronous operations without
   registering `async_hooks.createHook` callbacks.
2. On `SIGPROF`, the addon records monotonic timestamps around V8’s stack capture.
   If it can read the token, it copies the IDs before the interrupted thread resumes.
3. At collection, a stack gets IDs if its timestamp matches exactly one signal
   interval and that record contains a span. Continuous profiles retain every stack
   V8 recorded, including unmatched stacks. Snapshots keep only stacks whose
   trace was selected when the signal arrived. Requests sharing a trace ID keep
   its filter until the last local snapshot root ends.

`(garbage collector)`, `(idle)`, and `(program)` stacks follow the same matching
rule. During an observed GC, the handler uses the IDs of the span active at GC start.
Allocations from other spans can also contribute to that collection.
When the GC cache is inactive, the handler skips the span lookup if V8 has
disabled JavaScript execution. This covers nested collections that V8 omits
from its GC callbacks and can leave some native work without span IDs.

Each CPU profile reports its effective `samplingIntervalMicroseconds`. The
exporter writes `source.event.period` in whole milliseconds. Changing an active
SIGPROF snapshot from 1 ms to 10 ms gives the current window a period of `1`.
The next window reports `10` after collection restarts V8.
[Native sampler](../src/native_ext/signal_sampling.cpp) · [Context reader](../src/native_ext/signal_context_reader.cpp) · [Serializer](../src/profiling/utils.ts)

## Limits and diagnostics

Each profiler preallocates up to 16 MiB for context records based on its
collection window and the registered sampling rates. A faster inspector CPU
profiler can fill this buffer early. Stacks V8 records after that point appear
without IDs in continuous profiles and are omitted from snapshots.

Two counters are available on the native `CpuProfile` before export.

- `droppedSamples` counts signal context records discarded when the buffer was full.
- `contextMisses` counts V8 stacks without a unique signal match plus context
  registrations rejected when all 65,536 token slots are in use. GC frees a
  slot once its token is unreachable from both the context cache and async
  frames. A matched record with no active span contributes zero.

## Native allocation and binary compatibility

The signal handler uses preallocated storage. Linux and macOS builds resolve
addon symbols at load time. Linux builds also avoid a dependency on
`libstdc++`. Run the focused tests from a built checkout on a supported Linux
or macOS runtime.

```sh
npm test -- signal_sampling sampler_selection native_dependencies snapshot_profiling --test-concurrency=1
```
