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
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type {
  ProfilingStacktrace,
  SignalSamplingExtension,
} from '../../../src/profiling/types';
import { calibrateIntegerWork, runForCpuTime } from '../integer_workload';
import {
  assertFunctionSamples,
  assertIds,
} from '../signal_sampling_assertions';

async function main() {
  const { raiseSigprof }: { raiseSigprof(count: number): void } = require(
    process.argv[2]
  );
  const extension: SignalSamplingExtension =
    require('../../../src/native_ext').signalSampling;
  const manager = new SigprofProfilingContextManager(extension);
  const span = {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    traceFlags: 1,
  };
  const context = trace.setSpanContext(ROOT_CONTEXT, span);
  const work = calibrateIntegerWork(30);
  const inspector = new Session();
  inspector.connect();
  try {
    await inspector.post('Profiler.enable');
    await inspector.post('Profiler.setSamplingInterval', { interval: 1_000 });
    const options = {
      samplingIntervalMicroseconds: 2_000,
      collectionIntervalMs: 3_000,
    };
    const continuous = extension.start({ ...options, name: 'continuous' });
    const snapshot = extension.start({
      ...options,
      name: 'snapshot',
      onlyFilteredStacktraces: true,
    });
    assert.ok(extension.addTraceIdFilter(snapshot, span.traceId));
    manager.with(context, function workBeforeOverflow() {
      runForCpuTime(150, work);
    });

    await inspector.post('Profiler.start');
    // Fill the 3,750 slots per handle with a controlled burst on the isolate thread.
    raiseSigprof(5_000);
    for (const handle of [continuous, snapshot]) {
      assert.ok(
        (extension.getDroppedSamples(handle) ?? 0) > 0,
        `Expected context drops for handle ${handle} after the SIGPROF burst`
      );
    }
    manager.with(context, function workAfterOverflow() {
      runForCpuTime(150, work);
    });
    const filtered = extension.collect(snapshot)!;
    // Only the snapshot has room after collection. The continuous buffer stays full.
    manager.with(context, function workAfterSnapshotCollection() {
      runForCpuTime(150, work);
    });
    const profile = extension.stop(continuous)!;
    const restarted = extension.stop(snapshot)!;
    const { profile: inspectorProfile } = await inspector.post('Profiler.stop');
    assert.ok(
      inspectorProfile.nodes.some(
        ({ callFrame }) => callFrame.functionName === 'workAfterOverflow'
      ),
      'Expected the inspector to sample the work after overflow'
    );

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
