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

import { ROOT_CONTEXT } from '@opentelemetry/api';
import { strict as assert } from 'assert';
import { basename } from 'node:path';
import { describe, it } from 'node:test';
import {
  AllocationSample,
  HeapProfileNode,
  ProfilingExtension,
} from '../../src/profiling/types';
import {
  calibrateIntegerWork,
  runForCpuTime,
  spinForSampling,
} from './integer_workload';

const extension: ProfilingExtension =
  require('../../src/native_ext').profiling!;

function assertNanoSecondString(timestamp: any) {
  assert.equal(typeof timestamp, 'string');
  assert(
    /\d{19,}/.test(timestamp),
    `expected timestamp as a nanosecond string, got ${timestamp}`
  );
}

describe('profiling native extension', () => {
  it('calling stop without initialized profiling returns null', () => {
    assert.equal(extension.stop(0), null);
  });

  it('is possible to create a profiler', () => {
    const handle = extension.getOrCreateCpuProfiler({
      name: 'create-test',
      samplingIntervalMicroseconds: 10_000,
    });

    assert.ok(handle >= 0);
  });

  it('is possible to call start and stop multiple times', () => {
    const handle = extension.getOrCreateCpuProfiler({
      name: 'stop-test',
      samplingIntervalMicroseconds: 10_000,
    });

    assert.ok(extension.startCpuProfiler(handle));
    assert.strictEqual(extension.startCpuProfiler(handle), false);

    assert.notEqual(extension.stop(handle), null);
    assert.strictEqual(extension.stop(handle), null);
  });

  it('start reuses a stopped same-named profiler instead of colliding', () => {
    // Regression: the profiler registry is append-only (stop() only pauses),
    // so a second start() of the always-on profiler used to throw
    // "CpuProfiler: profiler already exists." This blocked remote config from
    // restarting the profiler to change the sampling interval or toggle memory
    // profiling. start() now reuses the stopped profiler.
    const name = 'start-reuse-test';
    const handle = extension.start({
      name,
      samplingIntervalMicroseconds: 10_000,
      recordDebugInfo: false,
    });
    assert.ok(handle >= 0);
    assert.notEqual(extension.stop(handle), null);

    // Restart with a different sampling interval: must not throw, and reuses
    // the same handle rather than allocating a new profiler.
    const handle2 = extension.start({
      name,
      samplingIntervalMicroseconds: 1_000,
      recordDebugInfo: false,
    });
    assert.strictEqual(handle2, handle);
    assert.notEqual(extension.stop(handle2), null);
  });

  it('start throws when the same-named profiler is still running', () => {
    const name = 'start-running-test';
    const handle = extension.start({
      name,
      samplingIntervalMicroseconds: 10_000,
      recordDebugInfo: false,
    });
    assert.ok(handle >= 0);

    assert.throws(
      () =>
        extension.start({
          name,
          samplingIntervalMicroseconds: 10_000,
          recordDebugInfo: false,
        }),
      /profiler already running/
    );

    extension.stop(handle);
  });

  it('getOrCreateCpuProfiler reuses a same-named profiler instead of allocating a new one', () => {
    // Regression for the snapshot profiler: an SDK stop/start cycle re-registers
    // the fixed 'splunk-snapshot-profiler' name. getOrCreateCpuProfiler reuses
    // the existing entry (re-applying options) and returns the same handle
    // instead of allocating a duplicate.
    const name = 'get-or-create-reuse-test';
    const handle = extension.getOrCreateCpuProfiler({
      name,
      samplingIntervalMicroseconds: 10_000,
    });
    assert.ok(handle >= 0);

    // Reconfigure with a different interval: reuses the same handle rather than
    // allocating a new profiler.
    const handle2 = extension.getOrCreateCpuProfiler({
      name,
      samplingIntervalMicroseconds: 1_000,
    });
    assert.strictEqual(handle2, handle);
  });

  it('keeps the interval that produced each profile when a running handle is reconfigured', (t) => {
    const name = 'active-interval-test';
    const handle = extension.start({
      name,
      samplingIntervalMicroseconds: 1_000,
    });
    t.after(() => {
      extension.stop(handle);
    });
    extension.getOrCreateCpuProfiler({
      name,
      samplingIntervalMicroseconds: 10_000,
    });
    assert.equal(extension.getSamplingIntervalMicroseconds(handle), 1_000);
    const fast = extension.collect(handle)!;
    assert.equal(fast.samplingIntervalMicroseconds, 1_000);
    assert.equal(extension.getSamplingIntervalMicroseconds(handle), 10_000);

    extension.getOrCreateCpuProfiler({
      name,
      samplingIntervalMicroseconds: 2_000,
    });
    assert.equal(extension.getSamplingIntervalMicroseconds(handle), 10_000);
    const slow = extension.stop(handle)!;
    assert.equal(slow.samplingIntervalMicroseconds, 10_000);

    assert.ok(extension.startCpuProfiler(handle));
    assert.equal(extension.stop(handle)!.samplingIntervalMicroseconds, 2_000);
  });

  it('filters span activations by the full binary trace ID', () => {
    const handle = extension.getOrCreateCpuProfiler({
      name: 'filter-test',
      samplingIntervalMicroseconds: 1000,
      onlyFilteredStacktraces: true,
    });

    const prefix = 'ab'.repeat(15);
    const included = prefix + 'ff';
    const excluded = prefix + 'fe';
    const malformed = prefix + 'fg';
    const includedSpan = '11'.repeat(8);
    const excludedSpan = '22'.repeat(8);

    function activate(traceId: string, spanId: string) {
      const ctx = ROOT_CONTEXT.setValue(Symbol(), spanId);
      extension.enterContext(ctx, traceId, spanId);
      spinForSampling(100);
      extension.exitContext(ctx);
    }

    extension.addTraceIdFilter(handle, included.toUpperCase());
    extension.removeTraceIdFilter(handle, malformed);
    assert.ok(extension.startCpuProfiler(handle));
    activate(included, includedSpan);
    activate(excluded, excludedSpan);
    activate(malformed, excludedSpan);
    extension.removeTraceIdFilter(handle, included);
    activate(included, excludedSpan);

    const profile1 = extension.stop(handle)!;
    assert.ok(profile1.stacktraces.length > 0);

    for (const sample of profile1.stacktraces) {
      assert.equal(sample.traceId?.toString('hex'), included);
      assert.equal(sample.spanId?.toString('hex'), includedSpan);
    }

    assert.ok(extension.startCpuProfiler(handle));
    activate(included, includedSpan);

    const profile2 = extension.stop(handle)!;
    assert.strictEqual(profile2.stacktraces.length, 0);
  });

  it('is possible to collect a cpu profile', () => {
    // returns null if no profiling started
    assert.equal(extension.collect(0), null);

    // Use a lower interval to make sure we capture something
    const handle = extension.start({
      name: 'test-profiler',
      samplingIntervalMicroseconds: 1_000,
      recordDebugInfo: false,
    });

    spinForSampling(200);

    const result = extension.collect(handle);

    assert.ok(result);

    // The types might not be what is declared in typescript, a sanity check.
    assert.equal(typeof result, 'object');
    const { stacktraces, startTimeNanos } = result;
    assertNanoSecondString(startTimeNanos);

    assert.strictEqual(typeof result.profilerStartDuration, 'number');
    assert.strictEqual(typeof result.profilerStopDuration, 'number');
    assert.strictEqual(typeof result.profilerProcessingStepDuration, 'number');

    assert(
      result.profilerStartDuration > 0,
      'expected profilerStartDuration > 0'
    );
    assert(
      result.profilerStopDuration > 0,
      'expected profilerStopDuration > 0'
    );
    assert(
      result.profilerProcessingStepDuration > 0,
      'expected profilerProcessingDuration > 0'
    );

    // Keep the expected count low, the first run of the profiler
    // has stacktraces with variable timestamps.
    const expectedStacktraceCount = 5;

    assert(
      stacktraces.length >= expectedStacktraceCount,
      `expected at least ${expectedStacktraceCount} stacktraces, got ${stacktraces.length}`
    );

    for (const { stacktrace, timestamp } of stacktraces) {
      // Don't bother checking for span and trace ID here.
      assert(Array.isArray(stacktrace));
      assertNanoSecondString(timestamp);

      for (const traceline of stacktrace) {
        assert(Array.isArray(traceline));
        assert.equal(traceline.length, 4);
        assert.equal(typeof traceline[0], 'string'); // filename
        assert.equal(typeof traceline[1], 'string'); // function name
        assert.equal(typeof traceline[2], 'number'); // line number
        assert.equal(typeof traceline[3], 'number'); // column number
      }
    }

    extension.stop(handle);
  });

  it('reuses deep stacks within each compatibility profile', (t) => {
    const busyWork = calibrateIntegerWork(45);
    function deepCaller(depth: number): number {
      return depth === 0 ? busyWork() : 1 + deepCaller(depth - 1);
    }

    const handle = extension.start({
      name: 'deep-stack-reuse',
      samplingIntervalMicroseconds: 1_000,
    });
    t.after(() => {
      extension.stop(handle);
    });

    function collectDeepStacks(window: number) {
      const deadline = performance.now() + 3_000;
      let mostDeepSamples = 0;
      do {
        runForCpuTime(150, () => deepCaller(150));
        const profile = extension.collect(handle);
        assert.ok(profile);
        const samples = profile.stacktraces.filter(
          ({ stacktrace }) =>
            stacktrace.length > 128 &&
            stacktrace.some((frame) => frame[1] === deepCaller.name)
        );
        const timestamps = new Set(samples.map((s) => s.timestamp));
        if (timestamps.size >= 2) {
          const stacks = new Set(samples.map((s) => s.stacktrace));
          assert.ok(
            stacks.size < timestamps.size,
            'Expected samples with different timestamps to share a stack'
          );
          return stacks;
        }
        mostDeepSamples = Math.max(mostDeepSamples, timestamps.size);
      } while (performance.now() < deadline);
      assert.fail(
        `Expected two distinct timestamps for stacks over 128 frames in profile ${window}, got at most ${mostDeepSamples} in one collection`
      );
    }

    const first = collectDeepStacks(1);
    const second = collectDeepStacks(2);
    for (const stack of second) {
      assert.ok(!first.has(stack), 'Expected a separate cache per profile');
    }
  });

  it('is possible to collect a heap profile', () => {
    assert.equal(extension.collectHeapProfile(), null);

    extension.startMemoryProfiling();

    function doAllocations() {
      const dump: string[] = [];

      for (let i = 0; i < 4096; i++) {
        dump.push(`abcd-${i}`.repeat(2048));
      }

      return dump;
    }

    doAllocations();

    const profile = extension.collectHeapProfile();

    assert.ok(profile);
    assert.equal(typeof profile.timestamp, 'number');
    assert(
      Date.now() - profile.timestamp <= 60_000,
      'not a feasible heap profile timestamp'
    );

    assert.strictEqual(typeof profile.profilerCollectDuration, 'number');
    assert.strictEqual(typeof profile.profilerProcessingStepDuration, 'number');

    assert(
      profile.profilerCollectDuration > 0,
      'expected profilerCollectDuration > 0'
    );

    assert(
      profile.profilerProcessingStepDuration > 0,
      'expected profilerProcessingDuration > 0'
    );

    const { treeMap, samples } = profile;

    assert(samples.length > 0, 'no allocation samples');

    let maybeLeaf: HeapProfileNode | undefined;
    let leafNodeId;
    for (const nodeId in treeMap) {
      const node = treeMap[nodeId];
      if (node.name === 'repeat') {
        maybeLeaf = node;
        leafNodeId = Number(nodeId);
        break;
      }
    }

    assert.notEqual(maybeLeaf, undefined);
    assert.notEqual(leafNodeId, undefined);
    const leaf = maybeLeaf!;
    assert.deepEqual(leaf.lineNumber, 0);
    assert.deepEqual(leaf.scriptName, '');
    assert.deepEqual(typeof leaf.parentId, 'number');

    const parentNode = treeMap[leaf.parentId];
    assert(parentNode.lineNumber > 0, 'parent line number can not be empty');
    assert(
      parentNode.scriptName.endsWith(basename(__filename)),
      'invalid parent node file name'
    );
    assert.deepEqual(parentNode.name, 'doAllocations');
    assert.deepEqual(typeof parentNode.parentId, 'number');

    // No point going up the tree any more

    let maybeSample: AllocationSample | undefined;

    for (const s of samples) {
      if (s.nodeId === leafNodeId) {
        maybeSample = s;
        break;
      }
    }

    assert.notEqual(maybeSample, undefined);
    const sample = maybeSample!;
    assert.deepEqual(typeof sample.size, 'number');
    assert(sample.size > 0, 'sample with zero size');

    extension.stopMemoryProfiling();
  });
});
