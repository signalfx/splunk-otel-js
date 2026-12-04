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

import './async_local_storage_only';
import { strict as assert } from 'node:assert';
import {
  context,
  propagation,
  ROOT_CONTEXT,
  trace,
  type SpanContext,
} from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { start, stop } from '../../../src';
import { loadExtension } from '../../../src/profiling';
import { V8InterruptProfilingContextManager } from '../../../src/profiling/V8InterruptProfilingContextManager';
import type {
  ContextSamplingExtension,
  CpuProfile,
  ProfilingStacktrace,
  SignalSamplingExtension,
} from '../../../src/profiling/types';
import { snapshotProfiler } from '../../../src/tracing/snapshots/Snapshots';
import { VOLUME_BAGGAGE_KEY } from '../../../src/tracing/snapshots/SnapshotPropagator';
import { spinForSampling } from '../integer_workload';

const missingSamplesExitCode = 2;

// Resolve the native binary using the real host platform. On Windows this is
// the real interrupt backend; on other hosts only the routing is simulated.
const nativeAddon: {
  signalSampling: SignalSamplingExtension;
  contextSampling: ContextSamplingExtension;
} = require('../../../src/native_ext');

const platform = process.argv[2];
assert.ok(['win32', 'darwin', 'linux'].includes(platform));
const platformDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'platform'
)!;
Object.defineProperty(process, 'platform', {
  configurable: true,
  value: platform,
});
delete process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
// Simulate a runtime whose signal reader is unavailable, using the real host's
// interrupt sampler for the complete SDK/export lifecycle.
if (platform === 'linux' || platform === 'darwin') {
  nativeAddon.signalSampling.isSupported = () => false;
}
process.env.SPLUNK_SNAPSHOT_PROFILER_ENABLED = 'true';
process.env.SPLUNK_SNAPSHOT_SAMPLING_INTERVAL = '1';

function busyWork() {
  spinForSampling(500);
}

function findMissingSamples(
  samples: ProfilingStacktrace[],
  expected: Record<string, SpanContext | undefined>
) {
  const missing: string[] = [];
  for (const [name, span] of Object.entries(expected)) {
    const matching = samples.filter(({ stacktrace }) =>
      stacktrace.some((frame) => frame[1] === name)
    );
    for (const sample of matching) {
      assert.equal(
        sample.traceId?.toString('hex'),
        span?.traceId,
        `Incorrect trace ID in ${name}`
      );
      assert.equal(
        sample.spanId?.toString('hex'),
        span?.spanId,
        `Incorrect span ID in ${name}`
      );
    }
    if (matching.length === 0) missing.push(name);
  }
  return missing;
}

async function main() {
  const continuousProfiles: CpuProfile[] = [];
  const snapshotProfiles: CpuProfile[] = [];
  try {
    start({
      serviceName: `${platform}-automatic-fallback-test`,
      tracing: {
        instrumentations: [],
        spanExporterFactory: () => new InMemorySpanExporter(),
      },
      profiling: {
        callstackInterval: 1,
        collectionDuration: 10_000,
        exporterFactory: () => [
          {
            async send(profile) {
              continuousProfiles.push(profile);
            },
            async sendHeapProfile() {},
          },
        ],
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
    assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
    const snapshots = snapshotProfiler();
    assert.ok(snapshots);
    assert.strictEqual(snapshots.extension, nativeAddon.contextSampling);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(snapshots.exporter);
    snapshots.exporter.send = async (profile) => {
      snapshotProfiles.push(profile);
    };

    const tracer = trace.getTracer('windows-fallback-test');
    function parent(traceId: string, volume: string) {
      return propagation.setBaggage(
        trace.setSpanContext(ROOT_CONTEXT, {
          traceId,
          spanId: '1234567890abcdef',
          traceFlags: 1,
          isRemote: true,
        }),
        propagation.createBaggage({ [VOLUME_BAGGAGE_KEY]: { value: volume } })
      );
    }
    const selected = tracer.startSpan(
      'selected',
      undefined,
      parent('11111111111111111111111111111111', 'highest')
    );
    const unselected = tracer.startSpan(
      'unselected',
      undefined,
      parent('22222222222222222222222222222222', 'off')
    );
    // The oracle reads IDs from the created spans, never from active context or
    // the profiling token. No new context.with wraps the asynchronous callbacks.
    const selectedIds = selected.spanContext();
    const unselectedIds = unselected.spanContext();
    assert.equal(snapshots.activeSnapshots, 1);
    await Promise.all([
      context.with(trace.setSpan(ROOT_CONTEXT, selected), async () => {
        try {
          await Promise.resolve();
          (function selectedAfterAwait() {
            busyWork();
          })();
          await new Promise<void>((resolve) => {
            setTimeout(() => {
              (function selectedTimer() {
                busyWork();
              })();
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
          (function unselectedAfterAwait() {
            busyWork();
          })();
          await new Promise<void>((resolve) => {
            setImmediate(() => {
              (function unselectedImmediate() {
                busyWork();
              })();
              resolve();
            });
          });
        } finally {
          unselected.end();
        }
      }),
    ]);
    (function rootAfterRequests() {
      busyWork();
    })();
    assert.equal(snapshots.activeSnapshots, 0);
    await stop();

    const continuous = continuousProfiles.flatMap((p) => p.stacktraces);
    const filtered = snapshotProfiles.flatMap((p) => p.stacktraces);
    const selectedWorkloads = {
      selectedAfterAwait: selectedIds,
      selectedTimer: selectedIds,
    };
    const missingContinuous = findMissingSamples(continuous, {
      ...selectedWorkloads,
      unselectedAfterAwait: unselectedIds,
      unselectedImmediate: unselectedIds,
      rootAfterRequests: undefined,
    });
    const missingSnapshot = findMissingSamples(filtered, selectedWorkloads);
    for (const sample of filtered) {
      assert.equal(sample.traceId?.toString('hex'), selectedIds.traceId);
      assert.equal(sample.spanId?.toString('hex'), selectedIds.spanId);
    }
    const missing = [
      ...missingContinuous.map((name) => `${name} (continuous profile)`),
      ...missingSnapshot.map((name) => `${name} (snapshot profile)`),
    ];
    if (missing.length > 0) {
      console.error(`No exported samples for ${missing.join(', ')}`);
      process.exitCode = missingSamplesExitCode;
      return;
    }
    console.log(
      `${platform} automatic interrupt fallback exported correlated samples`
    );
  } finally {
    await stop();
    Object.defineProperty(process, 'platform', platformDescriptor);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
