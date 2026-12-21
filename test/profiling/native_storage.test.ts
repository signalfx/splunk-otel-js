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
  isSpanContextValid,
  ROOT_CONTEXT,
  trace,
  TraceFlags,
} from '@opentelemetry/api';
import type { SpanContext } from '@opentelemetry/api';
import { strict as assert } from 'node:assert';
import { after, afterEach, before, describe, it } from 'node:test';
import { runInThisContext } from 'node:vm';
import { noopExtension } from '../../src/profiling';
import { V8InterruptProfilingContextManager } from '../../src/profiling/V8InterruptProfilingContextManager';
import { SigprofProfilingContextManager } from '../../src/profiling/SigprofProfilingContextManager';
import type {
  CpuProfile,
  ProfilingExtension,
  ProfilingStacktrace,
} from '../../src/profiling/types';
import { spinForSampling } from './integer_workload';

const addon = require('../../src/native_ext');
const filterLimitProfilerName = 'filter-limit';
const storageFilterProfilerName = 'storage-filters';
const nodeMajor = Number(process.versions.node.split('.')[0]);
const v8Major = Number(process.versions.v8.split('.')[0]);
const runtimeVariables: Record<string, unknown> = process.config.variables;
// Native support is asserted separately so it cannot hide a regression by
// silently skipping storage coverage on one of the supported runtime pairs.
const signalSupported =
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

function work(duration = 25) {
  spinForSampling(duration);
}

function matching(profile: CpuProfile, name: string, filename?: string) {
  return profile.stacktraces.filter(({ stacktrace }) =>
    stacktrace.some(
      ([file, fn]) =>
        fn === name && (filename === undefined || file === filename)
    )
  );
}

function assertIds(sample: ProfilingStacktrace, expected: SpanContext) {
  assert.equal(sample.traceId?.toString('hex'), expected.traceId);
  assert.equal(sample.spanId?.toString('hex'), expected.spanId);
}

it('returns false when adding a filter without a valid profiler handle', () => {
  for (const extension of [
    addon.profiling,
    addon.contextSampling,
    addon.signalSampling,
    noopExtension(),
  ]) {
    assert.equal(extension.addTraceIdFilter(-1, 'a'.repeat(32)), false);
  }
});

for (const [mode, backend, supported] of [
  ['compatibility', addon.profiling, true],
  ['v8_interrupt', addon.contextSampling, nodeMajor >= 24],
  ['signal', addon.signalSampling, signalSupported],
] as const) {
  it(
    `${mode} accepts 65,536 distinct trace filters per handle`,
    { skip: !supported },
    (t) => {
      const extension: ProfilingExtension = backend;
      const options = {
        name: filterLimitProfilerName,
        samplingIntervalMicroseconds: 10_000,
        onlyFilteredStacktraces: true,
      };
      const handle = extension.getOrCreateCpuProfiler(options);
      const traceId = (i: number) => i.toString(16).padStart(32, '0');
      const limit = 65_536;
      const extra = traceId(limit + 1);

      assert.equal(
        Reflect.apply(extension.addTraceIdFilter, extension, [Symbol(), extra]),
        false
      );
      assert.equal(extension.addTraceIdFilter(handle, 'g'.repeat(32)), false);
      assert.equal(extension.addTraceIdFilter(handle, traceId(0)), false);
      for (let i = 1; i <= limit; i++) {
        assert.equal(extension.addTraceIdFilter(handle, traceId(i)), true);
      }
      assert.equal(
        extension.addTraceIdFilter(handle, traceId(10).toUpperCase()),
        true
      );
      extension.removeTraceIdFilter(handle, extra);
      assert.equal(extension.addTraceIdFilter(handle, extra), false);

      const peer = extension.getOrCreateCpuProfiler({
        ...options,
        name: storageFilterProfilerName,
      });
      assert.equal(extension.addTraceIdFilter(peer, extra), true);
      t.after(() => extension.removeTraceIdFilter(peer, extra));
      extension.removeTraceIdFilter(handle, traceId(10));
      assert.equal(extension.addTraceIdFilter(handle, extra), true);
      assert.equal(extension.addTraceIdFilter(handle, traceId(10)), false);
    }
  );
}

for (const [mode, Manager, supported] of [
  ['v8_interrupt', V8InterruptProfilingContextManager, nodeMajor >= 24],
  ['signal', SigprofProfilingContextManager, signalSupported],
] as const) {
  describe(`${mode} sampler native storage`, { skip: !supported }, () => {
    const extension: ProfilingExtension =
      mode === 'signal' ? addon.signalSampling : addon.contextSampling;
    let manager:
      | V8InterruptProfilingContextManager
      | SigprofProfilingContextManager;
    const previous = new Map<string, string | undefined>();
    const handles = new Set<number>();

    before(() => {
      if (mode === 'signal') {
        assert.equal(
          addon.signalSampling.isSupported(),
          true,
          `SIGPROF must be supported on Node ${process.versions.node} / V8 ${process.versions.v8}`
        );
      }
      const variable = 'SPLUNK_PROFILER_CONTEXT_SAMPLER';
      previous.set(variable, process.env[variable]);
      process.env[variable] = mode;
      manager = new Manager().enable();
    });
    afterEach(() => {
      for (const handle of handles) extension.stop(handle);
      handles.clear();
    });
    after(() => {
      manager?.disable();
      for (const [variable, value] of previous) {
        if (value === undefined) delete process.env[variable];
        else process.env[variable] = value;
      }
    });

    it('reserves two named handles across stops and restarts', () => {
      const options = {
        name: filterLimitProfilerName,
        samplingIntervalMicroseconds: 1_000,
      };
      const peer = {
        ...options,
        name: storageFilterProfilerName,
        onlyFilteredStacktraces: true,
      };
      const third = { ...options, name: 'third' };
      const firstHandle = extension.start(options);
      handles.add(firstHandle);
      const peerHandle = extension.getOrCreateCpuProfiler(peer);
      handles.add(peerHandle);
      assert.notEqual(firstHandle, peerHandle);
      assert.equal(extension.getOrCreateCpuProfiler(options), firstHandle);
      assert.throws(() => extension.start(options), /already running/);
      assert.throws(() => extension.start(third), /at most 2 named profilers/);
      assert.ok(extension.startCpuProfiler(peerHandle));

      assert.ok(extension.stop(firstHandle));
      assert.ok(extension.stop(peerHandle));
      assert.throws(() => extension.getOrCreateCpuProfiler(third), RangeError);
      assert.equal(extension.start(options), firstHandle);
      assert.equal(extension.start(peer), peerHandle);
    });

    it('keeps distinct binary trace filters through growth, removal, and collection', () => {
      const entries = Array.from({ length: 41 }, (_, index) => {
        // Fourteen common bytes followed by a zero byte and a distinct byte:
        // treating these binary IDs as C strings would merge all the filters.
        const expected: SpanContext = {
          traceId: 'a5'.repeat(14) + (index + 1).toString(16).padStart(4, '0'),
          spanId: 'abcdef012345' + (index + 1).toString(16).padStart(4, '0'),
          traceFlags: TraceFlags.SAMPLED,
        };
        assert.ok(isSpanContextValid(expected));
        return {
          expected,
          context: trace.setSpanContext(ROOT_CONTEXT, expected),
        };
      });
      const selected = entries.slice(0, 40).map((entry, index) => {
        // Tag each workload in the stack so attribution is independent of clock skew.
        const filename = `/virtual/profiling/accepted-trace-${index + 1}.js`;
        const runWork: (work: () => void) => void = runInThisContext(
          '(function acceptedTraceWork(work) { work(); })',
          { filename }
        );
        return { ...entry, filename, runWork };
      });
      const handle = extension.start({
        name: storageFilterProfilerName,
        samplingIntervalMicroseconds: 1000,
        onlyFilteredStacktraces: true,
      });
      handles.add(handle);
      // OTel accepts both cases; either spelling must select the same ID.
      for (const [index, entry] of selected.entries()) {
        assert.ok(
          extension.addTraceIdFilter(
            handle,
            index % 2 === 0
              ? entry.expected.traceId
              : entry.expected.traceId.toUpperCase()
          )
        );
      }

      // Measure each trace again if the sampler missed its workload.
      const pending = new Set(selected);
      const deadline = performance.now() + 5000;
      do {
        for (const { context, runWork } of pending) {
          manager.with(context, runWork, undefined, work);
        }
        const profile = extension.collect(handle);
        assert.ok(profile);
        for (const entry of pending) {
          const samples = matching(
            profile,
            'acceptedTraceWork',
            entry.filename
          );
          for (const sample of samples) assertIds(sample, entry.expected);
          if (samples.length > 0) pending.delete(entry);
        }
      } while (pending.size > 0 && performance.now() < deadline);
      assert.equal(
        pending.size,
        0,
        `No samples for ${Array.from(pending, ({ expected }) => expected.traceId).join(', ')}`
      );

      const removed = [selected[0], selected[20], selected[39]];
      for (const entry of removed)
        extension.removeTraceIdFilter(handle, entry.expected.traceId);
      for (const entry of removed) {
        manager.with(entry.context, function removedTraceWork() {
          work();
        });
      }
      manager.with(entries[40].context, function excludedTraceWork() {
        work();
      });
      const survivor = selected[38];
      manager.with(survivor.context, function survivingTraceWork() {
        work();
      });

      const afterRemoval = extension.collect(handle);
      assert.ok(afterRemoval);
      assert.equal(matching(afterRemoval, 'acceptedTraceWork').length, 0);
      const surviving = matching(afterRemoval, 'survivingTraceWork');
      assert.ok(surviving.length);
      for (const sample of surviving) assertIds(sample, survivor.expected);
      assert.equal(matching(afterRemoval, 'removedTraceWork').length, 0);
      assert.equal(matching(afterRemoval, 'excludedTraceWork').length, 0);

      const readded = removed[0];
      extension.addTraceIdFilter(handle, readded.expected.traceId);
      extension.addTraceIdFilter(handle, readded.expected.traceId);
      manager.with(readded.context, function readdedTraceWork() {
        work();
      });
      extension.removeTraceIdFilter(handle, readded.expected.traceId);
      manager.with(readded.context, function removedAgainTraceWork() {
        work();
      });
      const second = extension.stop(handle)!;
      const restored = matching(second, 'readdedTraceWork');
      assert.ok(restored.length);
      for (const sample of restored) assertIds(sample, readded.expected);
      assert.equal(matching(second, 'removedAgainTraceWork').length, 0);
      assert.equal(matching(second, 'acceptedTraceWork').length, 0);
    });

    if (mode === 'v8_interrupt') {
      it('preserves UTF-8 stack strings and source locations across collect and restart', () => {
        const filename = '/virtual/profiling/étage-漢字-🧭.js';
        const invoke: () => void = runInThisContext(
          [
            '(function (spin) {',
            'function brûler_cœur() { spin(); }',
            'function 中間階層() { brûler_cœur(); }',
            'function τελευταίο() { 中間階層(); }',
            'return τελευταίο;',
            '})',
          ].join('\n'),
          { filename }
        )(() => work(process.platform === 'win32' ? 120 : 60));
        const expected: SpanContext = {
          traceId: 'abcdef0123456789'.repeat(2),
          spanId: '0123456789abcdef',
          traceFlags: TraceFlags.SAMPLED,
        };
        const context = trace.setSpanContext(ROOT_CONTEXT, expected);
        const handle = extension.start({
          name: storageFilterProfilerName,
          samplingIntervalMicroseconds: 1000,
        });
        handles.add(handle);
        const inspect = (profile: CpuProfile) => {
          const samples = matching(profile, 'brûler_cœur');
          assert.ok(samples.length);
          for (const sample of samples) {
            assertIds(sample, expected);
            const frames = sample.stacktrace.filter(
              (frame) => frame[0] === filename
            );
            assert.deepEqual(
              frames.map((frame) => frame.slice(0, 3)),
              [
                [filename, 'brûler_cœur', 2],
                [filename, '中間階層', 3],
                [filename, 'τελευταίο', 4],
              ]
            );
          }
        };
        manager.with(context, invoke);
        inspect(extension.collect(handle)!);
        manager.with(context, invoke);
        inspect(extension.stop(handle)!);
        assert.equal(extension.startCpuProfiler(handle), true);
        manager.with(context, invoke);
        inspect(extension.stop(handle)!);
      });
    }
  });
}
