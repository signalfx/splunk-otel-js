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
import { Session } from 'node:inspector/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type {
  ProfilingStacktrace,
  SignalSamplingExtension,
} from '../../../src/profiling/types';
import { calibrateIntegerWork } from '../integer_workload';
import {
  assertFunctionSamples,
  assertIds,
} from '../signal_sampling_assertions';

async function main() {
  const extension: SignalSamplingExtension =
    require('../../../src/native_ext').signalSampling;
  const manager = new SigprofProfilingContextManager(extension);
  const span = {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    traceFlags: 1,
  };
  const context = trace.setSpanContext(ROOT_CONTEXT, span);
  const work = calibrateIntegerWork(80);
  const inspector = new Session();
  inspector.connect();
  try {
    await inspector.post('Profiler.enable');
    await inspector.post('Profiler.setSamplingInterval', { interval: 1_000 });
    const overflowTimeoutMs = 3_000;
    const options = {
      samplingIntervalMicroseconds: 10_000,
      // Leave enough space that overflow within the timeout requires inspector ticks.
      collectionIntervalMs: overflowTimeoutMs,
    };
    const continuous = extension.start({ ...options, name: 'continuous' });
    const snapshot = extension.start({
      ...options,
      name: 'snapshot',
      onlyFilteredStacktraces: true,
    });
    assert.ok(extension.addTraceIdFilter(snapshot, span.traceId));
    manager.with(context, function workBeforeOverflow() {
      work();
    });

    // The inspector contributes 1 ms ticks to buffers sized for two 10 ms profilers.
    await inspector.post('Profiler.start');
    const deadline = performance.now() + overflowTimeoutMs;
    while (true) {
      const continuousDrops = extension.getDroppedSamples(continuous);
      const snapshotDrops = extension.getDroppedSamples(snapshot);
      if (continuousDrops && snapshotDrops) break;
      assert.ok(
        performance.now() < deadline,
        `Inspector sampling did not fill both context buffers (continuous drops: ${continuousDrops}, snapshot drops: ${snapshotDrops})`
      );
      await delay(10);
    }
    manager.with(context, function workAfterOverflow() {
      work();
    });
    const filtered = extension.collect(snapshot)!;
    // Only the snapshot has room after collection. The continuous buffer stays full.
    manager.with(context, function workAfterSnapshotCollection() {
      work();
    });
    const profile = extension.stop(continuous)!;
    const restarted = extension.stop(snapshot)!;
    await inspector.post('Profiler.stop');

    for (const result of [profile, filtered]) {
      assertFunctionSamples(result.stacktraces, 'workBeforeOverflow', span);
      assert.ok(
        (result.droppedSamples ?? 0) > 0,
        'Expected a full context buffer'
      );
      assert.ok(
        (result.contextMisses ?? 0) > 0,
        'Expected unmatched V8 samples'
      );
    }
    const isLateWork = ({ stacktrace }: ProfilingStacktrace) =>
      stacktrace.some(([, name]) => name === 'workAfterOverflow');
    const late = profile.stacktraces.filter(isLateWork);
    assert.ok(
      late.length > 0,
      'Continuous profile lost the stacks after overflow'
    );
    for (const sample of late) {
      assert.equal(sample.traceId, undefined);
      assert.equal(sample.spanId, undefined);
      assert.ok(BigInt(sample.timestamp) >= BigInt(profile.startTimeNanos));
    }

    assert.ok(
      !filtered.stacktraces.some(isLateWork),
      'Snapshot included unmatched work'
    );
    for (const sample of filtered.stacktraces) assertIds(sample, span);
    assertFunctionSamples(
      restarted.stacktraces,
      'workAfterSnapshotCollection',
      span
    );
    assertFunctionSamples(profile.stacktraces, 'workAfterSnapshotCollection');
  } finally {
    inspector.disconnect();
    manager.disable();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
