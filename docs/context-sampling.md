# V8 interrupt context sampling

`v8_interrupt` captures the synchronous JavaScript stack and the active span’s
trace and span IDs together on the main Node.js thread. `AsyncLocalStorage`
carries the IDs across `await`, timers, and nested scopes without registering
`async_hooks.createHook` callbacks. [Context manager](../src/profiling/V8InterruptProfilingContextManager.ts)

## When it runs

On Node.js 24+, this is the default on Windows, macOS, and Linux builds where
SIGPROF sampling is unavailable. The native addon reads the IDs from Node’s
internal `AsyncContextFrame`, enabled by default. With `--no-async-context-frame`,
the SDK logs an error and skips interrupt profiling. [Sampler defaults by platform](signal-sampling.md#minimum-nodejs-version)

To select this sampler explicitly for continuous profiling, set the override at startup.

```sh
SPLUNK_PROFILER_ENABLED=true \
SPLUNK_PROFILER_CONTEXT_SAMPLER=v8_interrupt \
node --require @splunk/otel/instrument app.js
```

The override also applies to trace snapshots (`SPLUNK_SNAPSHOT_PROFILER_ENABLED=true`).
For programmatic setup, start profiling and tracing together with `start()` so
the profiler can register its context manager first. [Profiling configuration](advanced-config.md#profiling)

## Sampling behavior

A native thread periodically requests an interrupt. Only one request can be
pending. V8 can service it inside a busy JavaScript loop, before control returns
to the event loop. Each stack is timestamped when V8 services the request.
Continuous profiles include stacks with no active span. Snapshots keep only
stacks whose trace ID was selected at capture time.

On Windows, the sampler uses a minimum interval of 1 ms and reports the
effective interval in the CPU profile.

Long synchronous native calls such as `crypto.pbkdf2Sync()` and garbage
collection can delay capture. Missed intervals leave gaps in the profile.
Even in JavaScript, expensive straight-line work can finish before the next
interrupt check. A cheap function entered immediately afterward can appear hot.

## Capture limits

Each profiler sizes its buffer limits from its collection interval and sampling
rate. It allows an extra 25% of the window (at least 250 ms) for late collection.
At 1 ms sampling and 30 s between collections, the limits are **37,500 stacks**
and **about 73 MiB** of sample data. The sampler allocates memory as it captures
stacks. Interval changes take effect after the current window is collected.

The stack limit ranges from 10,000 to 65,536. The byte budget allows 2 KiB per
expected tick, with a 16 MiB minimum and a 128 MiB maximum per profiler. Larger
stacks can exhaust that budget first. Each stack holds up to 128 frames, with
up to 1,024 UTF-8 bytes each for the function name and script name. The native
profile’s `droppedSamples` counts stacks discarded at either limit or because
allocation failed. [Native sampler](../src/native_ext/context_sampling.cpp)
