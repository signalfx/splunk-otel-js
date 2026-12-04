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

import {
  context,
  propagation,
  trace,
  ROOT_CONTEXT,
  TraceFlags,
} from '@opentelemetry/api';
import { Span as SdkSpan } from '@opentelemetry/sdk-trace';
import { strict as assert } from 'assert';
import { gunzipSync } from 'node:zlib';
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from 'node:test';
import { VOLUME_BAGGAGE_KEY } from '../../src/tracing/snapshots/SnapshotPropagator';
import { start } from '../../src';
import { spinForSampling } from '../profiling/integer_workload';
import { cleanEnvironment } from '../utils';
import { getEffectiveState } from '../../src/opamp/effective-state';
import {
  setSnapshotProfilingActive,
  SnapshotProfiler,
  snapshotProfiler,
} from '../../src/tracing/snapshots/Snapshots';
import { noopExtension } from '../../src/profiling';
import { perftools } from '../../src/profiling/proto/profile';
import type { ProfilingExtension } from '../../src/profiling/types';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { RandomIdGenerator } from '@opentelemetry/sdk-trace';
import { emptyResource } from '@opentelemetry/resources';

const NODE_MAJOR_VERSION = process.versions.node.split('.').map(Number)[0];

const TRACE_ID = 'aaaabbbbccccddddeeeeffff11112222';
const SPAN_ID = 'aaaabbbbccccdddd';

// Skipped on Node <20 due to the mock.timers API not yet working.
describe('snapshot profiling', { skip: NODE_MAJOR_VERSION < 20 }, () => {
  before(() => {
    mock.timers.enable({ apis: ['setInterval'] });
  });

  after(() => {
    mock.timers.reset();
  });

  beforeEach(() => {
    cleanEnvironment();
  });

  it('exports the effective sampling period for each window of an active snapshot', async (t) => {
    process.env.SPLUNK_SNAPSHOT_PROFILER_ENABLED = 'true';
    process.env.SPLUNK_SNAPSHOT_SAMPLING_INTERVAL = '2';

    start({
      serviceName: 'snapshot-test',
    });

    const profiler = snapshotProfiler();
    assert.ok(profiler);
    t.after(() => profiler.stop());
    assert.equal(getEffectiveState().snapshotSamplingInterval, 2);
    setSnapshotProfilingActive(true, 1);
    assert.equal(getEffectiveState().snapshotSamplingInterval, 1);

    const exporter = profiler.exporter;

    const logExporter = new InMemoryLogRecordExporter();
    t.mock.method(exporter, '_getExporter', () => logExporter);
    const send = t.mock.method(exporter, 'send');
    const matchingTraceId = Buffer.from(TRACE_ID, 'hex');

    async function collectAndCheckPeriod(expectedMs: number) {
      const index = send.mock.callCount();
      mock.timers.tick(30_000);
      assert.equal(send.mock.callCount(), index + 1);
      const call = send.mock.calls[index];
      const [profile] = call.arguments;
      assert.ok(profile.stacktraces.length > 0);
      assert.ok(
        profile.stacktraces.every((s) => s.traceId?.equals(matchingTraceId))
      );

      await call.result;
      const { body } = logExporter.getFinishedLogRecords()[index];
      assert.ok(typeof body === 'string');
      const pprof = perftools.profiles.Profile.decode(
        gunzipSync(Buffer.from(body, 'base64'))
      );
      const periodKey = pprof.stringTable.indexOf('source.event.period');
      assert.equal(pprof.sample.length, profile.stacktraces.length);
      for (const sample of pprof.sample) {
        const period = sample.label?.find(
          (label) => Number(label.key) === periodKey
        );
        assert.equal(Number(period?.num), expectedMs);
      }
    }

    assert.deepStrictEqual(exporter._instrumentationSource, 'snapshot');
    const resource = exporter._resource;

    assert.strictEqual(resource.attributes[ATTR_SERVICE_NAME], 'snapshot-test');

    const baggage = propagation.createBaggage({
      [VOLUME_BAGGAGE_KEY]: { value: 'highest' },
    });
    const parentCtx = propagation.setBaggage(
      trace.setSpanContext(ROOT_CONTEXT, {
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        isRemote: true,
        traceFlags: TraceFlags.SAMPLED,
      }),
      baggage
    );

    const tracer = trace.getTracer('test');

    const span = tracer.startSpan('child', undefined, parentCtx) as SdkSpan;
    assert.strictEqual(span.attributes['splunk.snapshot.profiling'], true);

    context.with(trace.setSpan(ROOT_CONTEXT, span), () => {
      spinForSampling(100);
    });

    setSnapshotProfilingActive(true, 5);
    setSnapshotProfilingActive(true, 10);
    assert.equal(getEffectiveState().snapshotSamplingInterval, 1);
    await collectAndCheckPeriod(1);
    assert.equal(getEffectiveState().snapshotSamplingInterval, 10);

    context.with(trace.setSpan(ROOT_CONTEXT, span), () => {
      spinForSampling(100);
    });
    await collectAndCheckPeriod(10);

    context.with(trace.setSpan(ROOT_CONTEXT, span), () => {
      spinForSampling(100);
    });
    span.end();

    const idGenerator = new RandomIdGenerator();
    const span2 = tracer.startSpan(
      's2',
      undefined,
      propagation.setBaggage(
        trace.setSpanContext(ROOT_CONTEXT, {
          traceId: idGenerator.generateTraceId(),
          spanId: idGenerator.generateSpanId(),
          traceFlags: TraceFlags.SAMPLED,
        }),
        propagation.createBaggage({
          [VOLUME_BAGGAGE_KEY]: { value: 'off' },
        })
      )
    );

    context.with(trace.setSpan(ROOT_CONTEXT, span2), () => {
      spinForSampling(100);
    });

    span2.end();

    await collectAndCheckPeriod(10);

    // The native profiler is still running during the linger period.
    setSnapshotProfilingActive(true, 20);
    assert.equal(getEffectiveState().snapshotSamplingInterval, 10);
    const exportCount = send.mock.callCount();
    mock.timers.tick(30_000);
    assert.equal(send.mock.callCount(), exportCount);
    assert.equal(getEffectiveState().snapshotSamplingInterval, 20);

    // A stopped handle reports its configured interval even without an export.
    const nativeStop = profiler.extension.stop.bind(profiler.extension);
    t.mock.method(profiler.extension, 'stop', (handle: number) => {
      nativeStop(handle);
      return null;
    });
    setSnapshotProfilingActive(false, 30);
    assert.equal(getEffectiveState().snapshotSamplingInterval, 30);
    assert.equal(send.mock.callCount(), exportCount);
  });
});

describe('snapshot profiler setActive', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  function highestVolumeContext(traceId: string, spanId: string) {
    return propagation.setBaggage(
      trace.setSpanContext(ROOT_CONTEXT, {
        traceId,
        spanId,
        isRemote: true,
        traceFlags: TraceFlags.SAMPLED,
      }),
      propagation.createBaggage({
        [VOLUME_BAGGAGE_KEY]: { value: 'highest' },
      })
    );
  }

  it('keeps each trace filter until its last snapshot root ends', (t) => {
    const extension = {
      ...noopExtension(),
      getOrCreateCpuProfiler: () => 1,
    };
    const add = t.mock.method(extension, 'addTraceIdFilter', () => true);
    const remove = t.mock.method(extension, 'removeTraceIdFilter');
    const profiler = new SnapshotProfiler(
      {
        serviceName: 'test',
        endpoint: 'http://localhost:4318',
        resource: emptyResource(),
        samplingIntervalMs: 1,
        collectionIntervalMs: 30_000,
        active: true,
      },
      extension
    );
    t.after(() => profiler.stop());
    const { traceSnapshotBegin: begin, traceSnapshotEnd: end } =
      profiler.processor;
    const otherTrace = 'b'.repeat(32);
    assert.ok(begin(TRACE_ID));
    assert.ok(begin(TRACE_ID.toUpperCase()));
    assert.ok(begin(otherTrace));
    assert.equal(profiler.activeSnapshots, 3);
    assert.deepEqual(
      add.mock.calls.map((call) => call.arguments[1]),
      [TRACE_ID, otherTrace]
    );

    end(TRACE_ID);
    assert.equal(remove.mock.callCount(), 0);
    end(otherTrace);
    assert.equal(remove.mock.calls[0].arguments[1], otherTrace);
    assert.equal(profiler.activeSnapshots, 1);
    assert.equal(profiler.stopTimeout, undefined);

    end(TRACE_ID.toUpperCase());
    assert.deepEqual(
      remove.mock.calls.map((call) => call.arguments[1]),
      [otherTrace, TRACE_ID]
    );
    assert.equal(profiler.activeSnapshots, 0);
    assert.ok(profiler.stopTimeout);
  });

  it('removes the native trace-id filters for in-flight traces when turned off', () => {
    // Turning callgraphs off mid-trace must drop the native trace-id filters of
    // any in-flight traces. The handle is reused on the next setActive(true) and
    // the native stop() does not clear the filter table, so leaving them behind
    // would leak filter entries across off/on cycles.
    const removed: string[] = [];
    const extension: ProfilingExtension = {
      ...noopExtension(),
      // Hand out a valid handle so begin records snapshots against it. The
      // constructor registers via getOrCreateCpuProfiler (reuse-by-name).
      getOrCreateCpuProfiler: () => 1,
      addTraceIdFilter: () => true,
      removeTraceIdFilter: (_handle: number, traceId: string) => {
        removed.push(traceId);
      },
    };
    const profiler = new SnapshotProfiler(
      {
        serviceName: 'test',
        endpoint: 'http://localhost:4318',
        resource: emptyResource(),
        samplingIntervalMs: 1,
        collectionIntervalMs: 30_000,
        active: true,
      },
      extension
    );

    const tracer = trace.getTracer('test');
    const traceA = 'aaaabbbbccccddddeeeeffff11112222';
    const traceB = 'bbbbccccddddeeeeffff111122223333';
    for (const [traceId, spanId] of [
      [traceA, 'aaaabbbbcccc0001'],
      [traceA, 'aaaabbbbcccc0002'],
      [traceB, 'aaaabbbbcccc0003'],
    ] as const) {
      const ctx = highestVolumeContext(traceId, spanId);
      const span = tracer.startSpan('child', undefined, ctx) as SdkSpan;
      profiler.processor.onStart(span, ctx);
    }

    profiler.setActive(false);

    // Each in-flight trace id is unfiltered exactly once (deduped across spans).
    assert.deepStrictEqual(removed.sort(), [traceB, traceA].sort());
    assert.strictEqual(profiler.activeSnapshots, 0);
  });

  it('removes the native trace-id filters for in-flight traces on stop', async () => {
    // stop() reuses the same native profiler across SDK start/stop cycles, and
    // native stop()/reset does not clear the filter table. In-flight traces
    // must have their trace-id filters removed on stop, or they leak into the
    // next start (mirrors the setActive(false) path).
    const removed: string[] = [];
    const extension: ProfilingExtension = {
      ...noopExtension(),
      getOrCreateCpuProfiler: () => 1,
      addTraceIdFilter: () => true,
      removeTraceIdFilter: (_handle: number, traceId: string) => {
        removed.push(traceId);
      },
    };
    const profiler = new SnapshotProfiler(
      {
        serviceName: 'test',
        endpoint: 'http://localhost:4318',
        resource: emptyResource(),
        samplingIntervalMs: 1,
        collectionIntervalMs: 30_000,
        active: true,
      },
      extension
    );

    const tracer = trace.getTracer('test');
    const traceA = 'aaaabbbbccccddddeeeeffff11112222';
    const traceB = 'bbbbccccddddeeeeffff111122223333';
    for (const [traceId, spanId] of [
      [traceA, 'aaaabbbbcccc0001'],
      [traceB, 'aaaabbbbcccc0002'],
    ] as const) {
      const ctx = highestVolumeContext(traceId, spanId);
      const span = tracer.startSpan('child', undefined, ctx) as SdkSpan;
      profiler.processor.onStart(span, ctx);
    }

    await profiler.stop();

    assert.deepStrictEqual(removed.sort(), [traceB, traceA].sort());
  });

  it('defaults the initial snapshot interval and applies a changed interval within native bounds', (t) => {
    const configured: number[] = [];
    const collectionIntervalMs = 4_500;
    const extension: ProfilingExtension = {
      ...noopExtension(),
      getOrCreateCpuProfiler: (options) => {
        assert.equal(options.collectionIntervalMs, collectionIntervalMs);
        assert.equal(
          options.maxSampleCutoffDelayMicroseconds,
          Math.floor(options.samplingIntervalMicroseconds / 2)
        );
        configured.push(options.samplingIntervalMicroseconds);
        return 1;
      },
      // Model the Windows interrupt sampler's 1 ms minimum.
      getSamplingIntervalMicroseconds: () =>
        Math.max(1_000, configured.at(-1)!),
    };
    const profiler = new SnapshotProfiler(
      {
        serviceName: 'test',
        endpoint: 'http://localhost:4318',
        resource: emptyResource(),
        samplingIntervalMs: NaN,
        collectionIntervalMs,
        active: true,
      },
      extension
    );

    t.after(() => profiler.stop());
    assert.deepStrictEqual(configured, [1_000]);
    profiler.setSamplingInterval(1.001);
    profiler.setSamplingInterval(0.5006);
    profiler.setSamplingInterval(0.501);
    profiler.setSamplingInterval(0);
    profiler.setSamplingInterval(-1);
    profiler.setSamplingInterval(NaN);
    assert.equal(profiler.effectiveSamplingIntervalMs, 1);
    profiler.setSamplingInterval(0.0001);
    profiler.setSamplingInterval(0.001);
    profiler.setSamplingInterval(Number.MAX_VALUE);
    profiler.setSamplingInterval(Infinity);
    profiler.setSamplingInterval(2_147_483.647);
    assert.deepStrictEqual(configured, [1_000, 1_001, 501, 1, 0x7fff_ffff]);
  });
});
