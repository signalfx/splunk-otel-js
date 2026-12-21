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
  ROOT_CONTEXT,
  trace,
  TraceFlags,
} from '@opentelemetry/api';
import type { SpanContext } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { start, stop } from '../../src';
import { loadExtension } from '../../src/profiling';
import { V8InterruptProfilingContextManager } from '../../src/profiling/V8InterruptProfilingContextManager';
import type {
  ContextSamplingExtension,
  CpuProfile,
  ProfilingExporter,
  ProfilingStacktrace,
} from '../../src/profiling/types';
import { VOLUME_BAGGAGE_KEY } from '../../src/tracing/snapshots/SnapshotPropagator';
import { snapshotProfiler } from '../../src/tracing/snapshots/Snapshots';
import { cleanEnvironment } from '../utils';
import { sampleAsyncAttachment } from './async_attachment';
import { spinForSampling } from './integer_workload';

function snapshotParent(traceId: string, volume: 'highest' | 'off') {
  return propagation.setBaggage(
    trace.setSpanContext(ROOT_CONTEXT, {
      traceId,
      spanId: '1234567890abcdef',
      isRemote: true,
      traceFlags: TraceFlags.SAMPLED,
    }),
    propagation.createBaggage({
      [VOLUME_BAGGAGE_KEY]: { value: volume },
    })
  );
}

function runInTimer(work: () => void) {
  return new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      try {
        work();
        resolve();
      } catch (error) {
        reject(error);
      }
    }, 0);
  });
}

function assertCorrelatedSamples(
  samples: ProfilingStacktrace[],
  functionName: string,
  expected?: SpanContext
) {
  const matching = samples.filter(({ stacktrace }) =>
    stacktrace.some((frame) => frame[1] === functionName)
  );
  assert.ok(matching.length > 0, `No exported samples in ${functionName}`);
  for (const sample of matching) {
    assert.equal(
      sample.traceId?.toString('hex'),
      expected?.traceId,
      functionName
    );
    assert.equal(
      sample.spanId?.toString('hex'),
      expected?.spanId,
      functionName
    );
  }
}

// The test runner executes this file in its own process so SDK globals are
// initialized through start(), independently of the native backend tests.
it(
  'exports continuous and filtered snapshot profiles using the ALS sampling context manager',
  { skip: Number(process.versions.node.split('.')[0]) < 24 },
  async (t) => {
    // Resolve any runtime-specific prebuild before cleaning SDK configuration.
    const nativeExtension: ContextSamplingExtension =
      require('../../src/native_ext').contextSampling;
    const previousEnvironment = { ...process.env };
    cleanEnvironment();
    process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = 'v8_interrupt';
    process.env.SPLUNK_SNAPSHOT_PROFILER_ENABLED = 'true';
    process.env.SPLUNK_SNAPSHOT_SAMPLING_INTERVAL = '1';

    t.after(async () => {
      await stop();
      for (const key of Object.keys(process.env)) {
        if (!(key in previousEnvironment)) delete process.env[key];
      }
      Object.assign(process.env, previousEnvironment);
    });

    const continuousProfiles: CpuProfile[] = [];
    const snapshotProfiles: CpuProfile[] = [];
    const exporter: ProfilingExporter = {
      async send(profile) {
        continuousProfiles.push(profile);
      },
      async sendHeapProfile() {},
    };

    const startProfiler = t.mock.method(nativeExtension, 'start');
    start({
      serviceName: 'context-sampling-integration',
      tracing: {
        instrumentations: [],
        spanExporterFactory: () => new InMemorySpanExporter(),
      },
      profiling: {
        callstackInterval: 1,
        collectionDuration: 30_000,
        exporterFactory: () => [exporter],
      },
      metrics: false,
      logging: false,
      opamp: false,
      secureapp: false,
    });

    assert.ok(
      context['_getContextManager']() instanceof
        V8InterruptProfilingContextManager
    );
    const snapshots = snapshotProfiler();
    assert.ok(snapshots);
    assert.strictEqual(loadExtension(), nativeExtension);
    assert.strictEqual(snapshots.extension, nativeExtension);
    assert.equal(startProfiler.mock.callCount(), 1);
    const continuous = startProfiler.mock.calls[0].result;
    assert.ok(typeof continuous === 'number');

    function spinUntilSampled(...handles: number[]) {
      const first = handles.map((handle) =>
        nativeExtension.getSampleCount(handle)
      );
      const deadline = performance.now() + 3_000;
      do {
        spinForSampling(25);
        const counts = handles.map((handle) =>
          nativeExtension.getSampleCount(handle)
        );
        if (
          counts.every((count, index) => (count ?? 0) > (first[index] ?? 0))
        ) {
          return;
        }
      } while (performance.now() < deadline);
      assert.fail(`No new samples for profiler handles ${handles.join(', ')}`);
    }

    // Both exporters are initialized on the next event-loop turn.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(snapshots.exporter);
    t.mock.method(snapshots.exporter, 'send', async (profile: CpuProfile) => {
      snapshotProfiles.push(profile);
    });

    const tracer = trace.getTracer('context-sampling-integration');
    const selected = tracer.startSpan(
      'selected',
      undefined,
      snapshotParent('11111111111111111111111111111111', 'highest')
    );
    const unselected = tracer.startSpan(
      'unselected',
      undefined,
      snapshotParent('22222222222222222222222222222222', 'off')
    );
    assert.equal(snapshots.activeSnapshots, 1);

    await Promise.all([
      context.with(trace.setSpan(ROOT_CONTEXT, selected), async () => {
        try {
          await Promise.resolve();
          assert.strictEqual(trace.getSpan(context.active()), selected);
          (function selectedAfterAwait() {
            spinUntilSampled(continuous, snapshots.profilerHandle);
          })();
          await runInTimer(function selectedTimerCallback() {
            spinUntilSampled(continuous, snapshots.profilerHandle);
          });
        } finally {
          selected.end();
        }
      }),
      context.with(trace.setSpan(ROOT_CONTEXT, unselected), async () => {
        try {
          await Promise.resolve();
          assert.strictEqual(trace.getSpan(context.active()), unselected);
          (function unselectedAfterAwait() {
            spinUntilSampled(continuous);
          })();
          await runInTimer(function unselectedTimerCallback() {
            spinUntilSampled(continuous);
          });
        } finally {
          unselected.end();
        }
      }),
    ]);

    // Ending the selected span removes its filter before collection. Samples
    // already captured for it must survive until the SDK flushes both profiles.
    assert.equal(snapshots.activeSnapshots, 0);
    const attached = await sampleAsyncAttachment(() =>
      spinUntilSampled(continuous)
    );
    await stop();

    const continuousSamples = continuousProfiles.flatMap(
      (profile) => profile.stacktraces
    );
    const snapshotSamples = snapshotProfiles.flatMap(
      (profile) => profile.stacktraces
    );
    await t.test(
      'keeps an asynchronously attached span out of exported caller samples',
      () => {
        assertCorrelatedSamples(
          continuousSamples,
          'attachedChildWork',
          attached
        );
        assertCorrelatedSamples(continuousSamples, 'callerWhileChildPending');
        assertCorrelatedSamples(continuousSamples, 'callerAfterChildDisposal');
      }
    );
    for (const functionName of [
      'selectedAfterAwait',
      'selectedTimerCallback',
    ]) {
      assertCorrelatedSamples(
        continuousSamples,
        functionName,
        selected.spanContext()
      );
      assertCorrelatedSamples(
        snapshotSamples,
        functionName,
        selected.spanContext()
      );
    }
    for (const functionName of [
      'unselectedAfterAwait',
      'unselectedTimerCallback',
    ]) {
      assertCorrelatedSamples(
        continuousSamples,
        functionName,
        unselected.spanContext()
      );
    }
    assert.ok(snapshotSamples.length > 0);
    for (const sample of snapshotSamples) {
      assert.equal(
        sample.traceId?.toString('hex'),
        selected.spanContext().traceId
      );
      assert.equal(
        sample.spanId?.toString('hex'),
        selected.spanContext().spanId
      );
    }
  }
);
