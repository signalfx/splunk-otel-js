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

import { ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import type { SpanContext } from '@opentelemetry/api';
import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { Session } from 'node:inspector/promises';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { runInThisContext } from 'node:vm';
import { loadExtension } from '../../src/profiling';
import { V8InterruptProfilingContextManager } from '../../src/profiling/V8InterruptProfilingContextManager';
import type {
  ContextSamplingExtension,
  CpuProfile,
  NativeProfilingOptions,
} from '../../src/profiling/types';
import { calibrateIntegerWork, spinForSampling } from './integer_workload';

const nativeAddon = require('../../src/native_ext');
const extension: ContextSamplingExtension = nativeAddon.contextSampling;
const samplerVariable = 'SPLUNK_PROFILER_CONTEXT_SAMPLER';

const firstSpan: SpanContext = {
  traceId: '11111111111111111111111111111111',
  spanId: 'aaaaaaaaaaaaaaaa',
  traceFlags: TraceFlags.SAMPLED,
};
const secondSpan: SpanContext = {
  traceId: '22222222222222222222222222222222',
  spanId: 'bbbbbbbbbbbbbbbb',
  traceFlags: TraceFlags.SAMPLED,
};
const firstContext = trace.setSpanContext(ROOT_CONTEXT, firstSpan);
const secondContext = trace.setSpanContext(ROOT_CONTEXT, secondSpan);

function spin(durationMs = 75) {
  spinForSampling(durationMs);
}

async function countStackWalks(work: () => void) {
  const session = new Session();
  session.connect();
  let interrupts = 0;
  let walks = 0;
  session.on('NodeTracing.dataCollected', ({ params }) => {
    for (const { name, ph } of params.value as { name: string; ph: string }[]) {
      if (ph === 'E') continue;
      if (name === 'V8.InvokeApiInterruptCallbacks') interrupts++;
      if (name === 'CaptureDetailedStackTrace') walks++;
    }
  });
  try {
    await session.post('NodeTracing.start', {
      traceConfig: {
        includedCategories: [
          'v8.execute',
          'disabled-by-default-v8.stack_trace',
        ],
      },
    });
    work();
    const complete = once(session, 'NodeTracing.tracingComplete');
    await session.post('NodeTracing.stop');
    await complete;
    assert.ok(interrupts > 0, 'V8 must have serviced a sampling interrupt');
    return walks;
  } finally {
    session.disconnect();
  }
}

function samplesIn(profile: CpuProfile, functionName: string) {
  return profile.stacktraces.filter(({ stacktrace }) =>
    stacktrace.some((frame) => frame[1] === functionName)
  );
}

function assertSamples(
  profile: CpuProfile,
  functionName: string,
  expected?: SpanContext
) {
  const samples = samplesIn(profile, functionName);
  assert.ok(samples.length > 0, `No samples captured in ${functionName}`);
  for (const sample of samples) {
    assert.equal(
      sample.traceId?.toString('hex'),
      expected?.traceId,
      `Incorrect trace in ${functionName}`
    );
    assert.equal(
      sample.spanId?.toString('hex'),
      expected?.spanId,
      `Incorrect span in ${functionName}`
    );
    assert.match(sample.timestamp, /^\d{19,}$/);
    assert.ok(sample.stacktrace.length <= 128);
  }
}

describe(
  'V8 interrupt profiling backend',
  { skip: Number(process.versions.node.split('.')[0]) < 24 },
  () => {
    let manager: V8InterruptProfilingContextManager;
    let previousSampler: string | undefined;
    const handles = new Set<number>();
    const primary = { name: 'primary', samplingIntervalMicroseconds: 1_000 };
    const peer = { ...primary, name: 'peer' };

    function start(options: Partial<NativeProfilingOptions> = {}) {
      const handle = extension.start({ ...primary, ...options });
      handles.add(handle);
      return handle;
    }

    function selectTrace(t: TestContext, handle: number, traceId: string) {
      assert.ok(extension.addTraceIdFilter(handle, traceId));
      t.after(() => extension.removeTraceIdFilter(handle, traceId));
    }

    function runUntilSampled(
      handle: number,
      minimum: number,
      work: () => void
    ) {
      const deadline = performance.now() + 20_000;
      let samples: number;
      do {
        work();
        samples = extension.getSampleCount(handle) ?? 0;
      } while (samples < minimum && performance.now() < deadline);
      assert.ok(
        samples >= minimum,
        `Captured ${samples} of ${minimum} samples`
      );
    }

    before(() => {
      previousSampler = process.env[samplerVariable];
      process.env[samplerVariable] = 'v8_interrupt';
      assert.ok(extension, 'Rebuild the native addon for context sampling');
      manager = new V8InterruptProfilingContextManager().enable();
    });

    afterEach(() => {
      for (const handle of handles) extension.stop(handle);
      handles.clear();
    });

    after(() => {
      manager?.disable();
      if (previousSampler === undefined) delete process.env[samplerVariable];
      else process.env[samplerVariable] = previousSampler;
    });

    it('selects the interrupt backend when explicitly requested', () => {
      assert.strictEqual(loadExtension(), extension);
      try {
        process.env[samplerVariable] = 'compatibility';
        assert.strictEqual(loadExtension(), nativeAddon.profiling);
      } finally {
        process.env[samplerVariable] = 'v8_interrupt';
      }
    });

    async function runInterleavedRequests() {
      const first = manager.with(firstContext, async () => {
        (function firstBeforeAwait() {
          spin();
        })();
        await Promise.resolve();
        (function firstAfterAwait() {
          spin();
        })();
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            (function firstTimerCallback() {
              spin();
            })();
            resolve();
          }, 0);
        });
        (function firstAfterTimer() {
          spin();
        })();
      });
      const second = manager.with(secondContext, async () => {
        (function secondBeforeAwait() {
          spin();
        })();
        await Promise.resolve();
        (function secondAfterAwait() {
          spin();
        })();
        await new Promise<void>((resolve) => setImmediate(resolve));
        (function secondAfterImmediate() {
          spin();
        })();
      });
      await Promise.all([first, second]);
      (function outsideRequests() {
        spin();
      })();
    }

    it('captures the executing span after awaits and timers in interleaved requests', async () => {
      const handle = start();
      const expected = {
        firstBeforeAwait: firstSpan,
        firstAfterAwait: firstSpan,
        firstTimerCallback: firstSpan,
        firstAfterTimer: firstSpan,
        secondBeforeAwait: secondSpan,
        secondAfterAwait: secondSpan,
        secondAfterImmediate: secondSpan,
        outsideRequests: undefined,
      };
      const pending = new Set(Object.keys(expected));
      const deadline = performance.now() + 5000;
      // Repeat both requests together if a phase runs without a sample.
      do {
        await runInterleavedRequests();
        const profile = extension.collect(handle);
        assert.ok(profile);
        for (const [name, span] of Object.entries(expected)) {
          if (samplesIn(profile, name).length === 0) continue;
          assertSamples(profile, name, span);
          pending.delete(name);
        }
      } while (pending.size > 0 && performance.now() < deadline);
      assert.equal(
        pending.size,
        0,
        `No samples captured in ${Array.from(pending).join(', ')}`
      );
      assert.ok(extension.stop(handle));
    });

    it('restores nested spans, explicit root scopes, and throwing scopes', () => {
      const childSpan = { ...firstSpan, spanId: secondSpan.spanId };
      const childContext = trace.setSpanContext(firstContext, childSpan);
      const handle = start();
      manager.with(firstContext, () => {
        (function outerBeforeChild() {
          spin();
        })();
        manager.with(childContext, () => {
          (function nestedChild() {
            spin();
          })();
          manager.with(ROOT_CONTEXT, () => {
            (function explicitRoot() {
              spin();
            })();
          });
          (function childAfterRoot() {
            spin();
          })();
        });
        assert.throws(
          () =>
            manager.with(secondContext, () => {
              (function throwingChild() {
                spin();
              })();
              throw new Error('expected test exception');
            }),
          /expected test exception/
        );
        (function outerAfterException() {
          spin();
        })();
      });
      (function rootAfterException() {
        spin();
      })();

      const profile = extension.stop(handle)!;
      assertSamples(profile, 'outerBeforeChild', firstSpan);
      assertSamples(profile, 'nestedChild', childSpan);
      assertSamples(profile, 'explicitRoot');
      assertSamples(profile, 'childAfterRoot', childSpan);
      assertSamples(profile, 'throwingChild', secondSpan);
      assertSamples(profile, 'outerAfterException', firstSpan);
      assertSamples(profile, 'rootAfterException');
    });

    it('propagates the context of bound callbacks', () => {
      const handle = start();
      const bound = manager.bind(firstContext, function boundCallback() {
        spin();
      });
      manager.with(secondContext, bound);
      const profile = extension.stop(handle)!;
      assertSamples(profile, 'boundCallback', firstSpan);
    });

    it('keeps other AsyncLocalStorage stores independent of sampling tokens', async () => {
      const storage = new AsyncLocalStorage<Buffer>();
      const unrelatedToken = Buffer.alloc(24, 0xff);
      const nestedToken = Buffer.alloc(24, 0xee);
      const handle = start();
      try {
        await storage.run(unrelatedToken, async () => {
          await manager.with(firstContext, async () => {
            await Promise.resolve();
            assert.strictEqual(storage.getStore(), unrelatedToken);
            await storage.run(nestedToken, async () => {
              await new Promise<void>((resolve) => setImmediate(resolve));
              assert.strictEqual(storage.getStore(), nestedToken);
              (function otherStorageNested() {
                spin();
              })();
            });
            assert.strictEqual(storage.getStore(), unrelatedToken);
            (function otherStorageRestored() {
              spin();
            })();
          });
          assert.strictEqual(storage.getStore(), unrelatedToken);
          (function otherStorageWithoutSpan() {
            spin();
          })();
        });
        assert.equal(storage.getStore(), undefined);
        const profile = extension.stop(handle)!;
        assertSamples(profile, 'otherStorageNested', firstSpan);
        assertSamples(profile, 'otherStorageRestored', firstSpan);
        assertSamples(profile, 'otherStorageWithoutSpan');
      } finally {
        storage.disable();
      }
    });

    it('samples concurrent profilers at independent intervals and stops them independently', () => {
      const fast = start({ samplingIntervalMicroseconds: 1000 });
      const slow = start({ ...peer, samplingIntervalMicroseconds: 20_000 });
      manager.with(firstContext, function concurrentSamplers() {
        spin();
        spin();
      });
      const fastProfile = extension.stop(fast)!;
      const slowProfile = extension.collect(slow)!;
      assertSamples(fastProfile, 'concurrentSamplers', firstSpan);
      assertSamples(slowProfile, 'concurrentSamplers', firstSpan);
      assert.ok(
        fastProfile.stacktraces.length > slowProfile.stacktraces.length,
        'The 1 ms sampler should capture more samples than the 20 ms sampler'
      );
      // The runner may miss every tick in a single short work window.
      const deadline = performance.now() + 1000;
      let remainingProfile: CpuProfile | null;
      do {
        manager.with(secondContext, function remainingSampler() {
          spin();
        });
        remainingProfile = extension.collect(slow);
        assert.ok(remainingProfile);
      } while (
        samplesIn(remainingProfile, 'remainingSampler').length === 0 &&
        performance.now() < deadline
      );
      assertSamples(remainingProfile, 'remainingSampler', secondSpan);
      assert.equal(extension.collect(fast), null);
      assert.ok(extension.stop(slow));
      assert.equal(extension.collect(slow), null);
    });

    it('preserves the 11 ms continuous sampling rate alongside 10 ms snapshots', (t) => {
      const continuous = start({ samplingIntervalMicroseconds: 11_000 });
      const snapshot = start({
        ...peer,
        samplingIntervalMicroseconds: 10_000,
        onlyFilteredStacktraces: true,
      });
      selectTrace(t, snapshot, firstSpan.traceId);
      manager.with(firstContext, () => spin(600));

      const snapshotCount = samplesIn(extension.stop(snapshot)!, 'spin').length;
      const continuousCount = samplesIn(
        extension.stop(continuous)!,
        'spin'
      ).length;
      assert.ok(snapshotCount > 0, 'Expected samples in the selected trace');
      // Allow for timer jitter around the expected 10/11 ratio. Scheduling
      // from each capture cuts the continuous count to about half.
      assert.ok(
        continuousCount >= snapshotCount * 0.75,
        `Captured ${continuousCount} continuous samples for ${snapshotCount} snapshot samples`
      );
    });

    it('walks the stack only when a due profiler accepts the trace', async (t) => {
      const snapshot = start({ onlyFilteredStacktraces: true });
      selectTrace(t, snapshot, firstSpan.traceId);
      const selected = () => manager.with(firstContext, spin);
      const unrelated = () => manager.with(secondContext, spin);
      const slow = start({ ...peer, samplingIntervalMicroseconds: 60_000_000 });
      assert.equal(await countStackWalks(unrelated), 0);
      extension.stop(slow);

      extension.removeTraceIdFilter(snapshot, firstSpan.traceId);
      assert.equal(
        await countStackWalks(selected),
        0,
        'Empty filter during linger'
      );

      assert.ok(extension.addTraceIdFilter(snapshot, firstSpan.traceId));
      assert.ok((await countStackWalks(selected)) > 0);
      const continuous = start(peer);
      assert.ok((await countStackWalks(unrelated)) > 0);
      assertSamples(extension.stop(continuous)!, 'spin', secondSpan);
      const profile = extension.stop(snapshot)!;
      assertSamples(profile, 'spin', firstSpan);
      assert.equal(profile.droppedSamples, 0);
    });

    it(
      'skips stack walks after reaching the sample count limit',
      {
        skip:
          process.platform === 'win32' &&
          'Capturing 10,000 timed samples takes several minutes on Windows',
      },
      async () => {
        // Keep frames shallow enough to reach the count limit before the byte limit.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const capped = start({
          samplingIntervalMicroseconds: 50,
          collectionIntervalMs: 1,
        });
        runUntilSampled(capped, 10_000, spin);

        assert.equal(await countStackWalks(spin), 0);
        const profile = extension.collect(capped)!;
        assert.equal(profile.stacktraces.length, 10_000);
        assert.ok(profile.droppedSamples! > 0);
        assert.ok((await countStackWalks(spin)) > 0);
      }
    );

    it('sizes snapshot retention for the collection window at the same sampling rate', async (t) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Match 30 s at 1 ms, using a faster timer where the platform allows it.
      const windows = process.platform === 'win32';
      const micros = windows ? 1_000 : 50;
      const longCollectionIntervalMs = (30_000 * micros) / 1_000;
      const short = {
        ...primary,
        samplingIntervalMicroseconds: micros,
        collectionIntervalMs: 1,
        onlyFilteredStacktraces: true,
      };
      const snapshot = start(short);
      selectTrace(t, snapshot, firstSpan.traceId);
      assert.equal(
        extension.getOrCreateCpuProfiler({
          ...short,
          collectionIntervalMs: longCollectionIntervalMs,
        }),
        snapshot
      );
      extension.collect(snapshot);
      // A pending shorter window must not truncate the window being recorded.
      assert.equal(extension.getOrCreateCpuProfiler(short), snapshot);

      // Deep stacks exhaust the short window's byte budget in a few hundred ticks.
      const name = 'selectedWork'.padEnd(900, 'x');
      const workload = {
        [name](depth: number) {
          if (depth > 1) workload[name](depth - 1);
          else spin();
        },
      };
      const deepStackDepth = 96;
      const deepSampleCount = 300;
      manager.with(firstContext, () => {
        runUntilSampled(snapshot, windows ? deepSampleCount : 11_000, () =>
          workload[name](windows ? deepStackDepth : 2)
        );
        (function lateWindowWork() {
          runUntilSampled(
            snapshot,
            extension.getSampleCount(snapshot)! + 1,
            spin
          );
        })();
      });

      const profile = extension.collect(snapshot)!;
      assert.equal(profile.droppedSamples, 0);
      const workloadSamples = samplesIn(profile, name);
      if (!windows) assert.ok(workloadSamples.length > 10_000);
      const workloadNameBytes = workloadSamples.reduce(
        (bytes, { stacktrace }) =>
          bytes +
          stacktrace.filter((frame) => frame[1] === name).length * name.length,
        0
      );
      assert.ok(workloadNameBytes > 16 * 1024 * 1024);
      assertSamples(profile, 'lateWindowWork', firstSpan);

      // Count the same deep stacks using a peer with the larger retention budget.
      const control = start({
        ...peer,
        samplingIntervalMicroseconds: micros,
        collectionIntervalMs: longCollectionIntervalMs,
      });
      manager.with(firstContext, () =>
        runUntilSampled(control, deepSampleCount, () =>
          workload[name](deepStackDepth)
        )
      );
      const full = extension.collect(snapshot)!;
      assert.ok(full.droppedSamples! > 0);
      const retained = samplesIn(full, name).length;
      assert.ok(retained > 0 && retained < deepSampleCount);
      manager.with(firstContext, function afterByteLimit() {
        runUntilSampled(snapshot, 1, spin);
      });
      const next = extension.stop(snapshot)!;
      assert.equal(next.droppedSamples, 0);
      assertSamples(next, 'afterByteLimit', firstSpan);
    });

    it('decides trace filtering when the sample is captured', (t) => {
      const handle = start({ onlyFilteredStacktraces: true });
      selectTrace(t, handle, firstSpan.traceId);
      manager.with(firstContext, function acceptedBeforeRemoval() {
        // Give Windows more time to service the interrupt before removing the filter.
        spin(process.platform === 'win32' ? 150 : 75);
      });
      manager.with(secondContext, function neverAccepted() {
        spin();
      });
      extension.removeTraceIdFilter(handle, firstSpan.traceId);
      manager.with(firstContext, function rejectedAfterRemoval() {
        spin();
      });
      const profile = extension.collect(handle)!;
      assertSamples(profile, 'acceptedBeforeRemoval', firstSpan);
      assert.ok(
        profile.stacktraces.every(
          (sample) => sample.traceId?.toString('hex') === firstSpan.traceId
        )
      );
      assert.ok(
        !profile.stacktraces.some((sample) =>
          sample.stacktrace.some((frame) =>
            ['neverAccepted', 'rejectedAfterRemoval'].includes(
              frame[1] as string
            )
          )
        )
      );
      manager.with(firstContext, spin);
      assert.equal(extension.stop(handle)!.stacktraces.length, 0);
    });

    it('reuses stacks across spans while preserving distinct caller columns', () => {
      const busyWork = calibrateIntegerWork(75);
      const callSites: (work: () => void) => void = runInThisContext(
        '(function interruptSites(work) { work(); work(); })'
      );
      const run = () => callSites(busyWork);
      const handle = start();
      const [previous, next] = Array.from({ length: 2 }, () => {
        for (const context of [firstContext, secondContext]) {
          manager.with(context, run);
        }
        const samples = samplesIn(extension.collect(handle)!, 'interruptSites');
        const firstByStack = new Map(
          samples
            .filter((s) => s.traceId?.toString('hex') === firstSpan.traceId)
            .map((s) => [s.stacktrace, s])
        );
        const sharedColumns = new Set<number>();
        for (const sample of samples) {
          if (sample.traceId?.toString('hex') !== secondSpan.traceId) continue;
          const first = firstByStack.get(sample.stacktrace);
          if (!first) continue;
          assert.equal(first.spanId?.toString('hex'), firstSpan.spanId);
          assert.equal(sample.spanId?.toString('hex'), secondSpan.spanId);
          assert.notEqual(sample.timestamp, first.timestamp);
          const caller = sample.stacktrace.find(
            (f) => f[1] === 'interruptSites'
          )!;
          sharedColumns.add(caller[3]);
        }
        assert.equal(
          sharedColumns.size,
          2,
          'Expected a shared stack at each call site'
        );
        return new Set(samples.map((s) => s.stacktrace));
      });

      for (const stack of next) {
        assert.ok(
          !previous.has(stack),
          'Expected each collection to own its stack arrays'
        );
      }
    });

    it('drains collected samples and reuses stopped profiler handles', () => {
      const handle = start();
      manager.with(firstContext, function beforeFirstCollection() {
        spin();
      });
      const first = extension.collect(handle)!;
      assertSamples(first, 'beforeFirstCollection', firstSpan);
      manager.with(secondContext, function afterFirstCollection() {
        spin();
      });
      const second = extension.collect(handle)!;
      assertSamples(second, 'afterFirstCollection', secondSpan);
      assert.ok(
        !second.stacktraces.some(({ stacktrace }) =>
          stacktrace.some((frame) => frame[1] === 'beforeFirstCollection')
        )
      );
      assert.ok(extension.stop(handle));
      assert.equal(extension.stop(handle), null);
      assert.equal(extension.collect(handle), null);

      const restarted = start({ samplingIntervalMicroseconds: 2000 });
      assert.equal(restarted, handle);
      assert.equal(extension.startCpuProfiler(handle), false);
      manager.with(firstContext, function afterRestart() {
        spin();
      });
      assertSamples(extension.stop(handle)!, 'afterRestart', firstSpan);
      assert.equal(extension.startCpuProfiler(handle), true);
      manager.with(secondContext, function afterHandleRestart() {
        spin();
      });
      assertSamples(extension.stop(handle)!, 'afterHandleRestart', secondSpan);
    });

    it('applies a running profiler interval change at collection', () => {
      const handle = start();
      assert.equal(
        extension.getOrCreateCpuProfiler({
          ...primary,
          samplingIntervalMicroseconds: 1_000_000,
        }),
        handle
      );
      manager.with(firstContext, function currentIntervalUnchanged() {
        spin();
      });
      const collected = extension.collect(handle)!;
      assert.equal(collected.samplingIntervalMicroseconds, 1_000);
      assertSamples(collected, 'currentIntervalUnchanged', firstSpan);

      manager.with(firstContext, spin);
      const slow = extension.collect(handle)!;
      assert.equal(slow.samplingIntervalMicroseconds, 1_000_000);
      assert.equal(
        slow.stacktraces.length,
        0,
        'The 1 s sampler must not sample a 75 ms window'
      );
      assert.equal(
        extension.stop(handle)!.samplingIntervalMicroseconds,
        1_000_000
      );

      assert.equal(extension.getOrCreateCpuProfiler(primary), handle);
      assert.equal(extension.startCpuProfiler(handle), true);
      manager.with(secondContext, function updatedStoppedInterval() {
        spin();
      });
      const fast = extension.stop(handle)!;
      assert.equal(fast.samplingIntervalMicroseconds, 1_000);
      assertSamples(fast, 'updatedStoppedInterval', secondSpan);
    });

    it('wakes the requester for a shorter interval after an empty collection', () => {
      const handle = start({ samplingIntervalMicroseconds: 5_000_000 });
      assert.equal(extension.getOrCreateCpuProfiler(primary), handle);
      const empty = extension.collect(handle)!;
      assert.equal(empty.samplingIntervalMicroseconds, 5_000_000);
      assert.equal(empty.stacktraces.length, 0);

      manager.with(firstContext, function afterShorterInterval() {
        spin();
      });
      const fast = extension.stop(handle)!;
      assert.equal(fast.samplingIntervalMicroseconds, 1_000);
      assertSamples(fast, 'afterShorterInterval', firstSpan);
    });

    it('applies a 1 ms minimum sampling interval on Windows', () => {
      for (const requested of [1, 999, 1_000, 2_000]) {
        const handle = start({ samplingIntervalMicroseconds: requested });
        const expected =
          process.platform === 'win32' ? Math.max(1_000, requested) : requested;
        assert.equal(
          extension.getSamplingIntervalMicroseconds(handle),
          expected
        );
        const profile = extension.stop(handle)!;
        assert.equal(profile.samplingIntervalMicroseconds, expected);
      }
    });

    it('rejects invalid sampling intervals', () => {
      for (const samplingIntervalMicroseconds of [
        0,
        -1,
        NaN,
        Infinity,
        0.5,
        999.5,
        2 ** 31,
      ]) {
        assert.throws(
          () =>
            extension.getOrCreateCpuProfiler({
              ...primary,
              samplingIntervalMicroseconds,
            }),
          /interval|sampling/i
        );
      }
    });

    it('works without createHook and exits with an active sampler', () => {
      const output = execFileSync(
        process.execPath,
        [
          '--require',
          require.resolve('ts-node/register/transpile-only'),
          join(__dirname, 'fixtures/context_sampling_exit.ts'),
        ],
        {
          encoding: 'utf8',
          timeout: 20_000,
          env: { ...process.env, [samplerVariable]: 'v8_interrupt' },
        }
      );
      assert.match(output, /context sampling completed without hooks/);
    });

    it('samples safely during allocation, GC, and modified built-in prototypes', () => {
      const output = execFileSync(
        process.execPath,
        [
          '--expose-gc',
          '--require',
          require.resolve('ts-node/register/transpile-only'),
          join(__dirname, 'fixtures/context_sampling_safety.ts'),
        ],
        {
          encoding: 'utf8',
          timeout: 20_000,
          env: { ...process.env, [samplerVariable]: 'v8_interrupt' },
        }
      );
      assert.match(output, /context sampling safety checks completed/);
    });

    it(
      'rejects the legacy AsyncLocalStorage implementation',
      {
        skip: !process.allowedNodeEnvironmentFlags.has(
          '--no-async-context-frame'
        ),
      },
      () => {
        const output = execFileSync(
          process.execPath,
          [
            '--no-async-context-frame',
            '--require',
            require.resolve('ts-node/register/transpile-only'),
            join(__dirname, 'fixtures/context_sampling_safety.ts'),
            '--expect-unsupported',
          ],
          {
            encoding: 'utf8',
            timeout: 20_000,
            env: { ...process.env, [samplerVariable]: 'v8_interrupt' },
          }
        );
        assert.match(output, /legacy AsyncLocalStorage rejected/);
      }
    );
  }
);
