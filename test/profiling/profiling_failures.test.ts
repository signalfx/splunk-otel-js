/*
 * Copyright Splunk Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, it } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { diag, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { start, stop } from '../../src';
import { getEffectiveState } from '../../src/opamp/effective-state';
import {
  _setDefaultOptions,
  loadExtension,
  noopExtension,
  startProfiling,
} from '../../src/profiling';
import { SpanActivationRecordingContextManager } from '../../src/profiling/compatibility/SpanActivationRecordingContextManager';
import { V8InterruptProfilingContextManager } from '../../src/profiling/V8InterruptProfilingContextManager';
import type { StartProfilingOptions } from '../../src/profiling';
import {
  isSnapshotProfilingActive,
  snapshotProfiler,
} from '../../src/tracing/snapshots/Snapshots';
import { cleanEnvironment } from '../utils';

const hasInterruptSampler = Number(process.versions.node.split('.')[0]) >= 24;
let errors: unknown[][];

beforeEach((t) => {
  cleanEnvironment();
  process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = hasInterruptSampler
    ? 'v8_interrupt'
    : 'compatibility';
  process.env.SPLUNK_SNAPSHOT_PROFILER_ENABLED = 'true';
  errors = [];
  t.mock.method(diag, 'error', (...args: unknown[]) => errors.push(args));
});
afterEach(stop);

function startProfilers(profiling: StartProfilingOptions | boolean = true) {
  start({ serviceName: 'test-app', profiling, tracing: false, metrics: false });
}

it('exports application spans when the sampler setting is invalid', async () => {
  process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = 'typo';
  const exporter = new InMemorySpanExporter();
  const processor = new SimpleSpanProcessor({ exporter });
  start({
    serviceName: 'test-app',
    profiling: { memoryProfilingEnabled: true },
    tracing: { instrumentations: [], spanProcessorFactory: () => processor },
  });
  await trace.getTracer('app').startActiveSpan('request', async (span) => {
    await nextTurn();
    assert.strictEqual(trace.getActiveSpan(), span);
    span.end();
  });
  await processor.forceFlush();
  assert.deepEqual(
    exporter.getFinishedSpans().map((span) => span.name),
    ['request']
  );
  assert.equal(getEffectiveState().profilerEnabled, false);
  assert.equal(getEffectiveState().memoryProfilerEnabled, false);
  assert.equal(isSnapshotProfilingActive(), false);
  assert.ok(errors.some(([message]) => String(message).includes('typo')));
});

for (const mode of ['signal', 'v8_interrupt']) {
  it(
    `exports application spans with ${mode} requested and AsyncContextFrame disabled`,
    {
      skip:
        !hasInterruptSampler ||
        !process.allowedNodeEnvironmentFlags.has('--no-async-context-frame'),
    },
    () => {
      const output = execFileSync(
        process.execPath,
        [
          '--no-async-context-frame',
          '--require',
          require.resolve('ts-node/register/transpile-only'),
          require.resolve('./fixtures/unsupported_async_context_frame.ts'),
        ],
        {
          encoding: 'utf8',
          timeout: 20_000,
          env: { ...process.env, SPLUNK_PROFILER_CONTEXT_SAMPLER: mode },
        }
      );
      assert.match(output, /request span exported/);
    }
  );
}

it('skips failed native CPU and snapshot starts and keeps the original diagnostics', (t) => {
  const extension = loadExtension()!;
  const failure = new Error('native CPU startup failed');
  t.mock.method(extension, 'start', () => {
    throw failure;
  });
  t.mock.method(extension, 'getOrCreateCpuProfiler', () => -1);
  startProfilers();
  assert.equal(getEffectiveState().profilerEnabled, false);
  assert.equal(getEffectiveState().snapshotProfilerEnabled, false);
  assert.ok(errors.some((args) => args.includes(failure)));
  assert.ok(errors.some((args) => args.join(' ').includes('invalid handle')));
});

it('stops the native CPU profiler once when deferred exporter setup throws', async (t) => {
  const extension = loadExtension()!;
  const stopped = t.mock.method(extension, 'stop');
  const failure = new Error('exporter setup failed');
  delete process.env.SPLUNK_SNAPSHOT_PROFILER_ENABLED;
  startProfilers({
    exporterFactory: () => {
      throw failure;
    },
  });
  assert.equal(getEffectiveState().profilerEnabled, true);
  await nextTurn();
  assert.ok(errors.some((args) => args.includes(failure)));
  assert.equal(getEffectiveState().profilerEnabled, false);
  await stop();
  assert.equal(stopped.mock.callCount(), 1);
});

it('preserves a running profiler when a second native start is rejected', async () => {
  const options = _setDefaultOptions({ exporterFactory: () => [] });
  const first = startProfiling(options);
  try {
    assert.equal(first.started, true);
    const second = startProfiling(options);
    assert.equal(second.started, false);
    await second.stop();
    assert.equal(getEffectiveState().profilerEnabled, true);
    assert.ok(
      errors.some((args) => args.join(' ').includes('already running'))
    );
  } finally {
    await first.stop();
  }
});

it('keeps the CPU profiler running when memory profiler startup throws', async (t) => {
  const extension = loadExtension()!;
  const failure = new Error('heap setup failed');
  t.mock.method(extension, 'startMemoryProfiling', () => {
    throw failure;
  });
  const stopHeap = t.mock.method(extension, 'stopMemoryProfiling');
  startProfilers({ memoryProfilingEnabled: true, exporterFactory: () => [] });
  assert.equal(getEffectiveState().profilerEnabled, true);
  assert.equal(getEffectiveState().memoryProfilerEnabled, false);
  assert.ok(errors.some((args) => args.includes(failure)));
  await stop();
  assert.equal(stopHeap.mock.callCount(), 0);
});

it('skips rejected filters and retries snapshot registration on the next request', (t) => {
  const extension = loadExtension()!;
  t.mock.method(extension, 'addTraceIdFilter', () => false, { times: 2 });
  const startCpu = t.mock.method(extension, 'startCpuProfiler');
  const remove = t.mock.method(extension, 'removeTraceIdFilter');
  startProfilers(false);
  const snapshots = snapshotProfiler()!;
  const traceId = 'a'.repeat(32);

  assert.equal(snapshots.processor.traceSnapshotBegin(traceId), false);
  assert.equal(snapshots.processor.traceSnapshotBegin(traceId), false);
  assert.equal(startCpu.mock.callCount(), 0);
  assert.equal(remove.mock.callCount(), 0);
  assert.equal(snapshots.activeSnapshots, 0);
  assert.equal(
    errors.filter((args) => args.includes('Unable to add the trace ID filter.'))
      .length,
    1
  );

  assert.equal(snapshots.processor.traceSnapshotBegin(traceId), true);
  assert.equal(startCpu.mock.callCount(), 1);
  assert.equal(snapshots.activeSnapshots, 1);
  snapshots.processor.traceSnapshotEnd(traceId);
  assert.equal(remove.mock.callCount(), 1);
});

it('rolls back only newly added filters on snapshot start failure', (t) => {
  const extension = loadExtension()!;
  const failure = new Error('native snapshot startup failed');
  const failStart = () => {
    throw failure;
  };
  const startCpu = t.mock.method(extension, 'startCpuProfiler');
  startCpu.mock.mockImplementationOnce(failStart);
  const remove = t.mock.method(extension, 'removeTraceIdFilter');
  startProfilers(false);
  const snapshots = snapshotProfiler()!;
  const traceId = 'a'.repeat(32);
  assert.equal(snapshots.processor.traceSnapshotBegin(traceId), false);
  assert.ok(errors.some((args) => args.includes(failure)));
  assert.equal(snapshots.activeSnapshots, 0);
  assert.equal(remove.mock.calls[0].arguments[1], traceId);
  assert.equal(snapshots.processor.traceSnapshotBegin(traceId), true);

  startCpu.mock.mockImplementationOnce(failStart);
  assert.equal(snapshots.processor.traceSnapshotBegin(traceId), false);
  assert.equal(snapshots.activeSnapshots, 1);
  assert.equal(remove.mock.callCount(), 1);
  snapshots.processor.traceSnapshotEnd(traceId);
  assert.equal(remove.mock.callCount(), 2);
});

it('preserves application callback errors when span ID extraction or diagnostic logging throws', (t) => {
  const ctx = ROOT_CONTEXT.setValue(Symbol('key'), 1);
  t.mock.method(ctx, 'getValue', () => {
    throw new Error('span lookup failed');
  });
  t.mock.method(diag, 'error', () => {
    throw new Error('logger failed');
  });
  for (const manager of [
    new SpanActivationRecordingContextManager(noopExtension()),
    new V8InterruptProfilingContextManager({
      ...noopExtension(),
      setContextStorage() {},
    }),
  ]) {
    const applicationError = new Error('application callback failed');
    const callback = t.mock.fn(() => {
      assert.equal(manager.active(), ctx);
      throw applicationError;
    });
    assert.throws(
      () => manager.with(ctx, callback),
      (error) => error === applicationError
    );
    assert.equal(callback.mock.callCount(), 1);
    assert.equal(manager.active(), ROOT_CONTEXT);
    manager.disable();
  }
});

it('rounds and clamps continuous sampling intervals before native startup', async (t) => {
  const nativeStart = t.mock.method(loadExtension()!, 'start');
  for (const [ms, micros] of [
    [1.001, 1_001],
    [0.5006, 501],
    [0.0001, 1],
    [2_147_483.648, 0x7fff_ffff],
    [Number.MAX_VALUE, 0x7fff_ffff],
    [Infinity, 0x7fff_ffff],
    [0, 1_000_000],
    [-1, 1_000_000],
    [-Infinity, 1_000_000],
    [NaN, 1_000_000],
  ]) {
    const profiler = startProfiling(
      _setDefaultOptions({
        callstackInterval: ms,
        collectionDuration: 100,
        exporterFactory: () => [],
      })
    );
    try {
      assert.equal(profiler.started, true);
      const { samplingIntervalMicroseconds, maxSampleCutoffDelayMicroseconds } =
        nativeStart.mock.calls.at(-1)!.arguments[0];
      assert.equal(samplingIntervalMicroseconds, micros);
      assert.equal(maxSampleCutoffDelayMicroseconds, Math.floor(micros / 2));
      const effective =
        process.platform === 'win32' && hasInterruptSampler
          ? Math.max(1_000, micros)
          : micros;
      assert.equal(getEffectiveState().callStackInterval, effective / 1_000);
    } finally {
      await profiler.stop();
    }
  }
  assert.deepEqual(errors, []);
});

it('starts both profilers with out-of-range sampling intervals from the environment', () => {
  process.env.SPLUNK_PROFILER_CALL_STACK_INTERVAL = '3000000';
  process.env.SPLUNK_SNAPSHOT_SAMPLING_INTERVAL = '-1';
  startProfilers({ exporterFactory: () => [] });

  const state = getEffectiveState();
  assert.equal(state.profilerEnabled, true);
  assert.equal(state.callStackInterval, 2_147_483.647);
  assert.equal(state.snapshotProfilerEnabled, true);
  assert.equal(state.snapshotSamplingInterval, 1);
  assert.deepEqual(errors, []);
});

it('caps continuous, heap, and snapshot collection at ten minutes', async (t) => {
  const maxMs = 600_000;
  process.env.SPLUNK_CPU_PROFILER_COLLECTION_INTERVAL = String(
    Number.MAX_SAFE_INTEGER
  );
  t.mock.timers.enable({ apis: ['setInterval'] });
  const extension = loadExtension()!;
  const continuousStart = t.mock.method(extension, 'start');
  const configureSnapshot = t.mock.method(extension, 'getOrCreateCpuProfiler');
  const collect = t.mock.method(extension, 'collect', () => null);
  const collectHeap = t.mock.method(
    extension,
    'collectHeapProfile',
    () => null
  );

  startProfilers({
    collectionDuration: maxMs + 1,
    memoryProfilingEnabled: true,
    exporterFactory: () => [],
  });
  await nextTurn();

  const continuous = continuousStart.mock.calls[0];
  assert.equal(continuous.arguments[0].collectionIntervalMs, maxMs);
  const snapshots = snapshotProfiler()!;
  snapshots.setSamplingInterval(2);
  assert.deepEqual(
    configureSnapshot.mock.calls.map(
      (call) => call.arguments[0].collectionIntervalMs
    ),
    [maxMs, maxMs]
  );

  t.mock.timers.tick(maxMs - 1);
  assert.equal(collect.mock.callCount(), 0);
  assert.equal(collectHeap.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.deepEqual(
    collect.mock.calls.map((call) => call.arguments[0]).sort(),
    [continuous.result, snapshots.profilerHandle].sort()
  );
  assert.equal(collectHeap.mock.callCount(), 1);
});
