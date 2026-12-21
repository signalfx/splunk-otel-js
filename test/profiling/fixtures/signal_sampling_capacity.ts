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
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type {
  CpuProfile,
  SignalSamplingExtension,
} from '../../../src/profiling/types';
import { calibrateIntegerWork, runForCpuTime } from '../integer_workload';
import { waitForDroppedSamples } from '../signal_sampling_assertions';

const extension: SignalSamplingExtension =
  require('../../../src/native_ext').signalSampling;

async function main() {
  const work = calibrateIntegerWork(30);
  const manager = new SigprofProfilingContextManager(extension);
  const traceId = 'a'.repeat(32);
  const earlyId = '1'.repeat(16);
  const lateId = '2'.repeat(16);
  const afterGrowthId = '3'.repeat(16);
  function runWithSpan(spanId: string) {
    manager.with(
      trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: 1 }),
      () => runForCpuTime(150, work)
    );
  }
  function hasSpan(profile: CpuProfile, spanId: string) {
    return profile.stacktraces.some(
      (s) => s.spanId?.toString('hex') === spanId
    );
  }

  const slowOptions = {
    name: 'slow',
    samplingIntervalMicroseconds: 5_000,
    collectionIntervalMs: 50,
  };
  const slow = extension.start(slowOptions);
  await waitForDroppedSamples(extension, { slow });
  const full = extension.stop(slow);
  assert.ok(full);
  assert.ok(
    (full.droppedSamples ?? 0) > 0,
    'late collection must report lost ticks'
  );

  assert.equal(
    extension.start({ ...slowOptions, collectionIntervalMs: 1_000 }),
    slow
  );
  runWithSpan(earlyId);
  // The shorter window applies on restart. Adding a peer must still reserve
  // space for the slow profiler's current one-second window.
  assert.equal(extension.getOrCreateCpuProfiler(slowOptions), slow);

  const fastOptions = {
    name: 'fast',
    samplingIntervalMicroseconds: 1_000,
    collectionIntervalMs: 4_000,
    onlyFilteredStacktraces: true,
  };
  const fast = extension.getOrCreateCpuProfiler(fastOptions);
  assert.equal(
    extension.getOrCreateCpuProfiler({
      ...fastOptions,
      samplingIntervalMicroseconds: 100,
    }),
    fast
  );
  assert.ok(extension.addTraceIdFilter(fast, traceId));
  assert.ok(extension.startCpuProfiler(fast));
  // The fast profiler keeps its 100 us interval until its next collection.
  assert.equal(extension.getOrCreateCpuProfiler(fastOptions), fast);
  await delay(700);
  runWithSpan(afterGrowthId);
  const first = extension.stop(slow);
  assert.ok(first);
  assert.equal(first.droppedSamples, 0);
  assert.ok(
    hasSpan(first, earlyId),
    'buffer growth must preserve existing records'
  );
  assert.ok(hasSpan(first, afterGrowthId));

  // Reuse the continuous handle with a longer window. Its new buffer must
  // account for the fast profiler's active 100 us interval.
  assert.equal(
    extension.start({
      ...slowOptions,
      samplingIntervalMicroseconds: 2_000,
      collectionIntervalMs: 4_000,
    }),
    slow
  );
  // Unselected signals also take slots. At 100 us this window can exceed the
  // old 10,000 limit with ample time left for selected work at the end.
  await delay(2_500);
  runWithSpan(lateId);
  const snapshot = extension.collect(fast);
  const continuous = extension.stop(slow);
  assert.ok(snapshot && continuous);
  assert.equal(snapshot.droppedSamples, 0);
  assert.equal(continuous.droppedSamples, 0);
  assert.ok(
    hasSpan(continuous, lateId),
    `Slow profiler lost the later work (${continuous.stacktraces.length} stacks, ${continuous.contextMisses} context misses)`
  );
  assert.ok(
    !hasSpan(continuous, earlyId),
    'restart must clear the previous window'
  );
  assert.ok(hasSpan(snapshot, lateId), 'fast profiler lost the later work');
  runWithSpan(earlyId);
  const next = extension.stop(fast);
  assert.ok(next);
  assert.equal(next.droppedSamples, 0);
  assert.ok(hasSpan(next, earlyId));
  assert.ok(!hasSpan(next, lateId), 'collection must reset the record count');

  // The longest Node timer and shortest native sample interval still fit
  // inside the per-handle memory ceiling.
  assert.equal(
    extension.getOrCreateCpuProfiler({
      ...fastOptions,
      samplingIntervalMicroseconds: 1,
      collectionIntervalMs: 2_147_483_647,
    }),
    fast
  );
  manager.disable();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
