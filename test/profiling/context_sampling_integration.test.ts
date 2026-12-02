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
  CpuProfile,
  ProfilingExporter,
  ProfilingStacktrace,
} from '../../src/profiling/types';
import { VOLUME_BAGGAGE_KEY } from '../../src/tracing/snapshots/SnapshotPropagator';
import { snapshotProfiler } from '../../src/tracing/snapshots/Snapshots';
import { cleanEnvironment, spinMs } from '../utils';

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

function spinForSampling() {
  // Time spent off CPU can consume a wall-clock spin without running the workload.
  const start = process.threadCpuUsage();
  let elapsedMicros: number;
  do {
    spinMs(10);
    const { user, system } = process.threadCpuUsage(start);
    elapsedMicros = user + system;
  } while (elapsedMicros < 75_000);
}

function selectedAfterAwait() {
  spinForSampling();
}

function selectedTimerCallback() {
  spinForSampling();
}

function unselectedAfterAwait() {
  spinForSampling();
}

function unselectedTimerCallback() {
  spinForSampling();
}

function assertCorrelatedSamples(
  samples: ProfilingStacktrace[],
  functionName: string,
  expected: SpanContext
) {
  const matching = samples.filter(({ stacktrace }) =>
    stacktrace.some((frame) => frame[1] === functionName)
  );
  assert.ok(matching.length > 0, `No exported samples in ${functionName}`);
  for (const sample of matching) {
    assert.equal(sample.traceId?.toString('hex'), expected.traceId);
    assert.equal(sample.spanId?.toString('hex'), expected.spanId);
  }
}

// The test runner executes this file in its own process so SDK globals are
// initialized through start(), independently of the native backend tests.
it(
  'exports continuous and filtered snapshot profiles using the ALS sampling context manager',
  { skip: Number(process.versions.node.split('.')[0]) < 24 },
  async (t) => {
    // Resolve any runtime-specific prebuild before cleaning SDK configuration.
    const nativeExtension = require('../../src/native_ext').contextSampling;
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

    start({
      serviceName: 'context-sampling-integration',
      tracing: {
        instrumentations: [],
        spanExporterFactory: () => new InMemorySpanExporter(),
      },
      profiling: {
        callstackInterval: 1,
        collectionDuration: 10_000,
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
          selectedAfterAwait();
          await new Promise<void>((resolve) => {
            setTimeout(() => {
              selectedTimerCallback();
              resolve();
            }, 0);
          });
        } finally {
          selected.end();
        }
      }),
      context.with(trace.setSpan(ROOT_CONTEXT, unselected), async () => {
        try {
          await Promise.resolve();
          assert.strictEqual(trace.getSpan(context.active()), unselected);
          unselectedAfterAwait();
          await new Promise<void>((resolve) => {
            setTimeout(() => {
              unselectedTimerCallback();
              resolve();
            }, 0);
          });
        } finally {
          unselected.end();
        }
      }),
    ]);

    // Ending the selected span removes its filter before collection. Samples
    // already captured for it must survive until the SDK flushes both profiles.
    assert.equal(snapshots.activeSnapshots, 0);
    await stop();

    const continuousSamples = continuousProfiles.flatMap(
      (profile) => profile.stacktraces
    );
    const snapshotSamples = snapshotProfiles.flatMap(
      (profile) => profile.stacktraces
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
