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
  diag,
  propagation,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { start, stop } from '../../src';
import { loadExtension } from '../../src/profiling';
import { SigprofProfilingContextManager } from '../../src/profiling/SigprofProfilingContextManager';
import { sampleAsyncAttachment } from './async_attachment';
import { calibrateIntegerWork } from './integer_workload';
import { assertFunctionSamples, assertIds } from './signal_sampling_assertions';
import type { CpuProfile } from '../../src/profiling/types';
import { VOLUME_BAGGAGE_KEY } from '../../src/tracing/snapshots/SnapshotPropagator';
import { snapshotProfiler } from '../../src/tracing/snapshots/Snapshots';
import { cleanEnvironment } from '../utils';

const nodeMajor = Number(process.versions.node.split('.')[0]);
const v8Major = Number(process.versions.v8.split('.')[0]);
const runtimeVariables: Record<string, unknown> = process.config.variables;
// Determine expected support independently of the native capability result,
// so a broken or disabled backend on a supported runtime fails these tests.
const supported =
  ((nodeMajor === 24 && v8Major === 13) ||
    ([25, 26].includes(nodeMajor) && v8Major === 14)) &&
  ['linux', 'darwin'].includes(process.platform) &&
  ['x64', 'arm64'].includes(process.arch) &&
  [
    'v8_enable_pointer_compression',
    'v8_enable_sandbox',
    'v8_enable_map_packing',
  ].every((option) => {
    const value = runtimeVariables[option];
    return (
      value === undefined || value === 0 || value === false || value === '0'
    );
  });

let busyWork: () => number;

function selectedAfterAwait() {
  return busyWork();
}

function selectedTimer() {
  return busyWork();
}

function unselectedWork() {
  return busyWork();
}

it(
  'automatically exports continuous and snapshot signal samples over repeated collection cycles',
  { skip: !supported },
  async (t) => {
    const nativeExtension = require('../../src/native_ext').signalSampling;
    assert.equal(
      nativeExtension.isSupported(),
      true,
      `SIGPROF must be supported on Node ${process.versions.node} / V8 ${process.versions.v8}`
    );
    busyWork = calibrateIntegerWork(60);
    const previousEnvironment = { ...process.env };
    cleanEnvironment();
    delete process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
    process.env.SPLUNK_SNAPSHOT_PROFILER_ENABLED = 'true';
    process.env.SPLUNK_SNAPSHOT_SAMPLING_INTERVAL = '1';
    const collectionIntervalMs = 20;
    process.env.SPLUNK_CPU_PROFILER_COLLECTION_INTERVAL =
      String(collectionIntervalMs);
    t.after(async () => {
      await stop();
      for (const key of Object.keys(process.env)) {
        if (!(key in previousEnvironment)) delete process.env[key];
      }
      Object.assign(process.env, previousEnvironment);
    });

    const continuousProfiles: CpuProfile[] = [];
    const snapshotProfiles: CpuProfile[] = [];
    const startContinuous = t.mock.method(nativeExtension, 'start');
    const configureSnapshot = t.mock.method(
      nativeExtension,
      'getOrCreateCpuProfiler'
    );
    start({
      serviceName: 'signal-sampling-integration',
      tracing: {
        instrumentations: [],
        spanExporterFactory: () => new InMemorySpanExporter(),
      },
      profiling: {
        callstackInterval: 1,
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
      context['_getContextManager']() instanceof SigprofProfilingContextManager
    );
    assert.strictEqual(loadExtension(), nativeExtension);
    assert.equal(
      startContinuous.mock.calls[0].arguments[0].collectionIntervalMs,
      collectionIntervalMs
    );
    assert.equal(
      configureSnapshot.mock.calls[0].arguments[0].collectionIntervalMs,
      collectionIntervalMs
    );
    const snapshots = snapshotProfiler();
    assert.ok(snapshots);
    assert.strictEqual(snapshots.extension, nativeExtension);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(snapshots.exporter);
    t.mock.method(snapshots.exporter, 'send', async (profile: CpuProfile) => {
      snapshotProfiles.push(profile);
    });

    const tracer = trace.getTracer('signal-sampling-integration');
    function parent(traceId: string, volume: 'highest' | 'off') {
      return propagation.setBaggage(
        trace.setSpanContext(ROOT_CONTEXT, {
          traceId,
          spanId: '1234567890abcdef',
          traceFlags: 1,
          isRemote: true,
        }),
        propagation.createBaggage({
          [VOLUME_BAGGAGE_KEY]: { value: volume },
        })
      );
    }
    for (let round = 0; round < 2; round++) {
      const selectedParent = parent(
        (round + 1).toString().repeat(32),
        'highest'
      );
      const first = tracer.startSpan(
        'first incoming request',
        undefined,
        selectedParent
      );
      const selected = tracer.startSpan('selected', undefined, selectedParent);
      const unselected = tracer.startSpan(
        'unselected',
        undefined,
        parent((round + 3).toString().repeat(32), 'off')
      );
      // Capture expected IDs directly from the independently created spans.
      const selectedIds = selected.spanContext();
      const unselectedIds = unselected.spanContext();
      assert.equal(snapshots.activeSnapshots, 2);
      first.end();
      // The other incoming request still owns the filter during all work below.
      assert.equal(snapshots.activeSnapshots, 1);
      await Promise.all([
        context.with(trace.setSpan(ROOT_CONTEXT, selected), async () => {
          try {
            await Promise.resolve();
            selectedAfterAwait();
            await new Promise<void>((resolve) => {
              setTimeout(() => {
                selectedTimer();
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
            unselectedWork();
          } finally {
            unselected.end();
          }
        }),
      ]);
      assert.equal(snapshots.activeSnapshots, 0);
      // Let both SDK collection intervals flush the completed work before
      // changing the expected IDs. The SDK has one tracing startup per process;
      // native stop/start is exercised separately in signal_sampling.test.ts.
      await new Promise<void>((resolve) => setTimeout(resolve, 60));

      const continuous = continuousProfiles
        .splice(0)
        .flatMap((p) => p.stacktraces);
      const filtered = snapshotProfiles.splice(0).flatMap((p) => p.stacktraces);
      for (const name of ['selectedAfterAwait', 'selectedTimer']) {
        assertFunctionSamples(continuous, name, selectedIds);
        assertFunctionSamples(filtered, name, selectedIds);
      }
      assertFunctionSamples(continuous, 'unselectedWork', unselectedIds);
      for (const sample of filtered) assertIds(sample, selectedIds);
    }
    const attached = await sampleAsyncAttachment(busyWork);
    await stop();
    const continuous = continuousProfiles.flatMap((p) => p.stacktraces);
    await t.test(
      'keeps an asynchronously attached span out of exported caller samples',
      () => {
        assertFunctionSamples(continuous, 'attachedChildWork', attached);
        assertFunctionSamples(continuous, 'callerWhileChildPending');
        assertFunctionSamples(continuous, 'callerAfterChildDisposal');
      }
    );
    process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = 'v8_interrupt';
    const diagnostic = t.mock.method(diag, 'error', () => {});
    assert.strictEqual(loadExtension(), undefined);
    assert.match(
      String(diagnostic.mock.calls[0].arguments[0]),
      /Cannot change SPLUNK_PROFILER_CONTEXT_SAMPLER after the signal context manager has been installed/
    );
    // An equivalent explicit selection remains valid after automatic startup.
    process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = 'SIGNAL';
    assert.strictEqual(loadExtension(), nativeExtension);
    delete process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
  }
);
