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
import { execFileSync, spawnSync } from 'node:child_process';
import { pbkdf2Sync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { loadExtension } from '../../src/profiling';
import { SigprofProfilingContextManager } from '../../src/profiling/SigprofProfilingContextManager';
import { calibrateIntegerWork, runForCpuTime } from './integer_workload';
import {
  assertFunctionSamples,
  assertIds,
  hasContextLabel,
} from './signal_sampling_assertions';
import type {
  CpuProfile,
  NativeProfilingOptions,
  ProfilingExtension,
} from '../../src/profiling/types';

const nativeAddon = require('../../src/native_ext');
const extension: ProfilingExtension = nativeAddon.signalSampling;
const samplerVariable = 'SPLUNK_PROFILER_CONTEXT_SAMPLER';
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

// Expected IDs come from these independently constructed contexts, never from
// context.active(), the sampler's tokens, or a previously observed sample.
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

let busyWork: () => number;

function assertSamples(
  profile: CpuProfile,
  functionName: string,
  expected?: SpanContext
) {
  assertFunctionSamples(profile.stacktraces, functionName, expected);
}

function epochNanoseconds() {
  return BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
}

it(
  'matches the OrderedHashMap instance type reported by V8',
  { skip: !supported },
  () => {
    const stats = execFileSync(
      process.execPath,
      ['--expose-gc', '--trace-gc-object-stats', '-e', 'global.gc()'],
      { encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }
    );
    const table = stats
      .split('\n')
      .find((line) => line.includes('"ORDERED_HASH_MAP_TYPE"'));
    assert.ok(table, 'V8 must report ORDERED_HASH_MAP_TYPE');
    assert.equal(JSON.parse(table).instance_type, 212);
  }
);

function buildSignalTestAddon(t: TestContext) {
  const nodeDir =
    process.env.npm_config_nodedir ?? resolve(dirname(process.execPath), '..');
  const headers = join(nodeDir, 'include/node');
  if (!existsSync(join(headers, 'node.h'))) {
    t.skip('Requires Node development headers');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'sigprof-ownership-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const addon = join(dir, 'ownership.node');
  const native = resolve(__dirname, '../../src/native_ext');
  const build = spawnSync(
    process.env.CXX ?? 'c++',
    [
      '-std=c++20',
      '-shared',
      ...(process.platform === 'darwin'
        ? [
            '-arch',
            process.arch === 'x64' ? 'x86_64' : process.arch,
            '-undefined',
            'dynamic_lookup',
          ]
        : []),
      '-fPIC',
      '-fvisibility=hidden',
      `-I${headers}`,
      `-I${native}`,
      join(native, 'signal_context_reader.cpp'),
      join(__dirname, 'fixtures/signal_reader_ownership.cpp'),
      '-o',
      addon,
    ],
    { encoding: 'utf8' }
  );
  if ((build.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    t.skip('Requires a C++ compiler');
    return;
  }
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr);
  return addon;
}

it(
  'reads the ALS token only with isolate ownership and skips live lookups during GC',
  { skip: !supported },
  (t) => {
    const addon = buildSignalTestAddon(t);
    if (!addon) return;
    const { initializeReader, checkOwnership } = require(addon);
    const storage = new AsyncLocalStorage();
    storage.run(1, () => initializeReader(storage));
    const token = 17;
    const [
      afterExit,
      whileUnlocked,
      beforeNested,
      afterNested,
      atGCStart,
      restoredToken,
    ] = storage.run(Object(token), () => checkOwnership());
    assert.equal(afterExit, 0, 'Token after exiting the isolate');
    assert.equal(whileUnlocked, 0, 'Token while the isolate is unlocked');
    assert.equal(beforeNested, 0, 'Live signal lookup in a GC prologue');
    assert.equal(
      afterNested,
      0,
      'Live signal lookup after a nested collection'
    );
    assert.equal(atGCStart, token, 'GC prologue can still cache the token');
    assert.equal(restoredToken, token);
  }
);

describe('signal sampling profiling backend', { skip: !supported }, () => {
  let manager: SigprofProfilingContextManager;
  const previousEnvironment = new Map<string, string | undefined>();
  const handles = new Set<number>();

  function start(options: Partial<NativeProfilingOptions> = {}) {
    const handle = extension.start({
      name: options.onlyFilteredStacktraces ? 'snapshot' : 'continuous',
      samplingIntervalMicroseconds: 1000,
      ...options,
    });
    handles.add(handle);
    return handle;
  }

  function selectTrace(t: TestContext, handle: number, traceId: string) {
    assert.ok(extension.addTraceIdFilter(handle, traceId));
    t.after(() => extension.removeTraceIdFilter(handle, traceId));
  }

  function runFixture(name: string, flags: string[] = [], args: string[] = []) {
    return execFileSync(
      process.execPath,
      [
        ...flags,
        '--require',
        require.resolve('ts-node/register/transpile-only'),
        join(__dirname, 'fixtures', name),
        ...args,
      ],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...process.env,
          [samplerVariable]: 'SIGNAL',
        },
      }
    );
  }

  before(() => {
    for (const variable of [samplerVariable]) {
      previousEnvironment.set(variable, process.env[variable]);
    }
    process.env[samplerVariable] = 'SIGNAL';
    assert.ok(extension, 'Rebuild the native addon for signal sampling');
    assert.equal(
      nativeAddon.signalSampling.isSupported(),
      true,
      `SIGPROF must be supported on Node ${process.versions.node} / V8 ${process.versions.v8}`
    );
    busyWork = calibrateIntegerWork(45);
    manager = new SigprofProfilingContextManager().enable();
  });

  afterEach(() => {
    for (const handle of handles) extension.stop(handle);
    handles.clear();
  });

  after(() => {
    manager?.disable();
    for (const [variable, previous] of previousEnvironment) {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    }
  });

  it('selects the signal backend when explicitly requested', () => {
    assert.strictEqual(loadExtension(), extension);
    try {
      process.env[samplerVariable] = 'compatibility';
      assert.strictEqual(loadExtension(), nativeAddon.profiling);
    } finally {
      process.env[samplerVariable] = 'SIGNAL';
    }
  });

  it('registers only valid span contexts with the native sampler', (t) => {
    const registration = t.mock.method(
      nativeAddon.signalSampling,
      'registerContext'
    );
    const unregisteredContexts = [
      ROOT_CONTEXT,
      ...[
        { traceId: 'g'.repeat(32) },
        { spanId: 'g'.repeat(16) },
        { traceId: '0'.repeat(32) },
        { spanId: '0'.repeat(16) },
        { traceId: '1'.repeat(31) },
        { spanId: 'a'.repeat(15) },
      ].map((invalidIds) =>
        trace.setSpanContext(ROOT_CONTEXT, { ...firstSpan, ...invalidIds })
      ),
    ];
    for (const context of unregisteredContexts) {
      // Invalid span IDs suppress profiling labels without changing normal
      // context propagation. Repeated activations must remain unregistered.
      for (let activation = 0; activation < 2; activation++) {
        manager.with(context, () => {
          assert.strictEqual(manager.active(), context);
        });
      }
    }
    assert.equal(registration.mock.callCount(), 0);

    const validContext = trace.setSpanContext(ROOT_CONTEXT, firstSpan);
    for (let activation = 0; activation < 2; activation++) {
      manager.with(validContext, () => {
        assert.strictEqual(manager.active(), validContext);
      });
    }
    assert.equal(registration.mock.callCount(), 1);
    assert.deepStrictEqual(registration.mock.calls[0].arguments, [
      validContext,
      firstSpan.traceId,
      firstSpan.spanId,
    ]);
  });

  it('returns zero for malformed native context registration arguments', () => {
    const registerContext = nativeAddon.signalSampling.registerContext;
    const cannotCoerce = {
      toString() {
        throw new Error('Native registration must not coerce ID arguments');
      },
    };
    const malformedArguments: unknown[][] = [
      [],
      [firstContext],
      [firstContext, firstSpan.traceId],
      [firstContext, firstSpan.traceId, firstSpan.spanId, 'extra'],
      [null, firstSpan.traceId, firstSpan.spanId],
      [42, firstSpan.traceId, firstSpan.spanId],
      [firstContext, cannotCoerce, firstSpan.spanId],
      [firstContext, firstSpan.traceId, cannotCoerce],
      [firstContext, firstSpan.traceId.slice(1), firstSpan.spanId],
      [firstContext, `${firstSpan.traceId}1`, firstSpan.spanId],
      [firstContext, firstSpan.traceId, firstSpan.spanId.slice(1)],
      [firstContext, firstSpan.traceId, `${firstSpan.spanId}a`],
    ];
    for (const args of malformedArguments) {
      assert.equal(registerContext(...args), 0);
    }
    // Rejections must not leave an exception pending or damage registration.
    assert.equal(
      typeof registerContext(firstContext, firstSpan.traceId, firstSpan.spanId),
      'object'
    );
  });

  it('accepts uppercase and two-byte IDs in contexts and trace filters', (t) => {
    const expected: SpanContext = {
      traceId: 'abcdef01'.repeat(4),
      spanId: 'abcdef01'.repeat(2),
      traceFlags: TraceFlags.SAMPLED,
    };
    const upperCaseContext = trace.setSpanContext(ROOT_CONTEXT, {
      ...expected,
      traceId: expected.traceId.toUpperCase(),
      spanId: expected.spanId.toUpperCase(),
    });
    const twoByteContext = trace.setSpanContext(ROOT_CONTEXT, {
      ...expected,
      // Valid ASCII substrings can retain their parent's two-byte storage.
      traceId: `\u0100${expected.traceId.toUpperCase()}`.slice(1),
      spanId: `\u0100${expected.spanId.toUpperCase()}`.slice(1),
    });
    const handle = start({ onlyFilteredStacktraces: true });
    selectTrace(t, handle, expected.traceId.toUpperCase());
    manager.with(upperCaseContext, function uppercaseContextWork() {
      busyWork();
    });
    manager.with(twoByteContext, function twoByteContextWork() {
      busyWork();
    });
    const profile = extension.stop(handle)!;
    assertSamples(profile, 'uppercaseContextWork', expected);
    assertSamples(profile, 'twoByteContextWork', expected);
    for (const sample of profile.stacktraces) assertIds(sample, expected);
  });

  it('keeps tracing active and omits child labels when native registration returns zero', (t) => {
    const parentContext = trace.setSpanContext(ROOT_CONTEXT, firstSpan);
    const childContext = trace.setSpanContext(parentContext, secondSpan);
    const registerContext = nativeAddon.signalSampling.registerContext;
    let failures = 0;
    t.mock.method(
      nativeAddon.signalSampling,
      'registerContext',
      (owner: object, traceId: string, spanId: string) => {
        if (owner === childContext) {
          failures++;
          // Exercise an actual rejected registration at the native boundary.
          return registerContext(owner, 'invalid', spanId);
        }
        return registerContext(owner, traceId, spanId);
      }
    );
    const handle = start();
    let calls = 0;
    manager.with(parentContext, () => {
      manager.with(childContext, function unregisteredChildWork() {
        calls++;
        assert.strictEqual(manager.active(), childContext);
        busyWork();
      });
      (function parentAfterRegistrationFailure() {
        assert.strictEqual(manager.active(), parentContext);
        busyWork();
      })();
    });
    assert.equal(calls, 1);
    assert.equal(failures, 1);
    assert.strictEqual(manager.active(), ROOT_CONTEXT);
    const profile = extension.stop(handle)!;
    assertSamples(profile, 'unregisteredChildWork');
    assertSamples(profile, 'parentAfterRegistrationFailure', firstSpan);
  });

  it('preserves independent IDs through interleaved async resumptions', async () => {
    const handle = start();
    const first = manager.with(firstContext, async () => {
      (function firstBeforeAwait() {
        busyWork();
      })();
      await Promise.resolve();
      (function firstAfterAwait() {
        busyWork();
      })();
      await new Promise<void>((resolve) => {
        process.nextTick(() => {
          (function firstNextTick() {
            busyWork();
          })();
          queueMicrotask(() => {
            (function firstMicrotask() {
              busyWork();
            })();
            resolve();
          });
        });
      });
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          (function firstTimer() {
            busyWork();
          })();
          resolve();
        }, 0);
      });
    });
    const second = manager.with(secondContext, async () => {
      (function secondBeforeAwait() {
        busyWork();
      })();
      await Promise.resolve();
      (function secondAfterAwait() {
        busyWork();
      })();
      await new Promise<void>((resolve) => setImmediate(resolve));
      (function secondAfterImmediate() {
        busyWork();
      })();
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          (function secondTimer() {
            busyWork();
          })();
          resolve();
        }, 0);
      });
    });
    await Promise.all([first, second]);
    (function rootAfterRequests() {
      busyWork();
    })();

    const profile = extension.stop(handle)!;
    assert.ok(profile);
    for (const name of [
      'firstBeforeAwait',
      'firstAfterAwait',
      'firstNextTick',
      'firstMicrotask',
      'firstTimer',
    ]) {
      assertSamples(profile, name, firstSpan);
    }
    for (const name of [
      'secondBeforeAwait',
      'secondAfterAwait',
      'secondAfterImmediate',
      'secondTimer',
    ]) {
      assertSamples(profile, name, secondSpan);
    }
    assertSamples(profile, 'rootAfterRequests');
  });

  it('restores parent and root contexts after nested and throwing scopes', () => {
    const childSpan = { ...firstSpan, spanId: secondSpan.spanId };
    const childContext = trace.setSpanContext(firstContext, childSpan);
    const handle = start();
    manager.with(firstContext, () => {
      manager.with(childContext, () => {
        (function nestedChild() {
          busyWork();
        })();
        manager.with(ROOT_CONTEXT, () => {
          (function explicitRoot() {
            busyWork();
          })();
        });
        (function childAfterRoot() {
          busyWork();
        })();
      });
      assert.throws(
        () =>
          manager.with(secondContext, () => {
            (function throwingScope() {
              busyWork();
            })();
            throw new Error('expected scope failure');
          }),
        /expected scope failure/
      );
      (function parentAfterException() {
        busyWork();
      })();
    });
    (function rootAfterException() {
      busyWork();
    })();

    const profile = extension.stop(handle)!;
    assertSamples(profile, 'nestedChild', childSpan);
    assertSamples(profile, 'explicitRoot');
    assertSamples(profile, 'childAfterRoot', childSpan);
    assertSamples(profile, 'throwingScope', secondSpan);
    assertSamples(profile, 'parentAfterException', firstSpan);
    assertSamples(profile, 'rootAfterException');
  });

  it('ignores unrelated ALS stores and honors explicitly bound callbacks', async () => {
    const storage = new AsyncLocalStorage<number>();
    const handle = start();
    try {
      await storage.run(1, async () => {
        await manager.with(firstContext, async () => {
          await Promise.resolve();
          assert.equal(storage.getStore(), 1);
          (function otherStorageWithSpan() {
            busyWork();
          })();
        });
        (function otherStorageAtRoot() {
          busyWork();
        })();
      });
      const bound = manager.bind(firstContext, function boundCallback() {
        busyWork();
      });
      manager.with(secondContext, bound);
      const profile = extension.stop(handle)!;
      assertSamples(profile, 'otherStorageWithSpan', firstSpan);
      assertSamples(profile, 'otherStorageAtRoot');
      assertSamples(profile, 'boundCallback', firstSpan);
    } finally {
      storage.disable();
    }
  });

  it('captures correlated samples while synchronous native crypto is executing', () => {
    const handle = start();
    const windows: {
      start: bigint;
      end: bigint;
      expected: SpanContext;
    }[] = [];
    for (const [context, expected] of [
      [firstContext, firstSpan],
      [secondContext, secondSpan],
    ] as const) {
      manager.with(context, function nativeCryptoWork() {
        const start = epochNanoseconds();
        const result = pbkdf2Sync('password', 'salt', 800_000, 32, 'sha256');
        const end = epochNanoseconds();
        assert.equal(result.length, 32);
        windows.push({ start, end, expected });
      });
    }
    const profile = extension.stop(handle)!;
    for (const window of windows) {
      // A deferred callback after pbkdf2Sync returns cannot satisfy this
      // interior window. The margins also exclude setup and return conversion.
      const margin = BigInt(5_000_000);
      const samples = profile.stacktraces.filter((sample) => {
        const timestamp = BigInt(sample.timestamp);
        return (
          hasContextLabel(sample) &&
          timestamp > window.start + margin &&
          timestamp < window.end - margin
        );
      });
      assert.ok(
        samples.length >= 3,
        'Expected samples inside native execution'
      );
      assert.ok(
        samples.some(({ stacktrace }) =>
          stacktrace.some((frame) => frame[1] === 'pbkdf2Sync')
        ),
        'Expected the synchronous crypto call in a sampled stack'
      );
      for (const sample of samples) assertIds(sample, window.expected);
    }
  });

  for (const filtered of [false, true]) {
    it(`labels marker-named leaf frames in a ${filtered ? 'filtered' : 'continuous'} profile`, (t) => {
      const handle = start({
        samplingIntervalMicroseconds: 500,
        collectionIntervalMs: 500,
        onlyFilteredStacktraces: filtered,
      });
      if (filtered) selectTrace(t, handle, firstSpan.traceId);

      // Keep the literal V8 marker names on the leaves that execute the work.
      const work = {
        '(idle)'(end: number) {
          while (performance.now() < end) {}
        },
        '(program)'(end: number) {
          while (performance.now() < end) {}
        },
        '(garbage collector)'(end: number) {
          while (performance.now() < end) {}
        },
      };
      for (const [name, fn] of Object.entries(work)) {
        manager.with(firstContext, () =>
          runForCpuTime(100, () => fn(performance.now() + 5))
        );
        const profile = extension.collect(handle)!;
        const samples = profile.stacktraces.filter(
          ({ stacktrace: [leaf] }) =>
            leaf?.[0] === __filename && leaf[1] === name
        );
        assertFunctionSamples(samples, name, firstSpan);
      }
    });
  }

  it('labels GC with the span at collection start and filters snapshots by that trace', (t) => {
    const options = {
      samplingIntervalMicroseconds: 250,
      collectionIntervalMs: 2000,
    };
    const continuous = start(options);
    const snapshot = start({ ...options, onlyFilteredStacktraces: true });
    selectTrace(t, snapshot, firstSpan.traceId);

    const retained: { id: number }[][] = [];
    const gcStacks = (profile: CpuProfile) =>
      profile.stacktraces.filter(
        (sample) => sample.stacktrace[0]?.[1] === '(garbage collector)'
      );
    for (const [context, expected] of [
      [firstContext, firstSpan],
      [ROOT_CONTEXT, undefined],
      [secondContext, secondSpan],
    ] as const) {
      manager.with(context, function allocatingUnderSpan() {
        busyWork();
        let batch = 0;
        runForCpuTime(450, () => {
          retained[batch++ % 4] = Array.from({ length: 20_000 }, (_, id) => ({
            id,
          }));
        });
      });

      const all = extension.collect(continuous)!;
      const selected = extension.collect(snapshot)!;
      assertSamples(all, 'allocatingUnderSpan', expected);
      const gc = gcStacks(all);
      assert.ok(gc.length > 0, 'Expected V8 to sample garbage collection');
      const labelled = gc.filter(hasContextLabel);
      assert.equal(labelled.length > 0, expected !== undefined);
      for (const sample of labelled) assertIds(sample, expected);

      const filtered = gcStacks(selected);
      assert.equal(filtered.length > 0, expected === firstSpan);
      for (const sample of filtered) assertIds(sample, firstSpan);
    }
  });

  it('omits the synchronous V8 startup sample from every window', () => {
    const handle = start({ samplingIntervalMicroseconds: 1_000_000 });
    const windows = Array.from({ length: 3 }, () => extension.collect(handle));
    windows.push(extension.stop(handle));
    assert.ok(extension.startCpuProfiler(handle));
    windows.push(extension.stop(handle));

    for (const profile of windows) {
      assert.ok(profile);
      assert.equal(profile.stacktraces.length, 0);
      assert.equal(profile.contextMisses, 0);
    }
  });

  it('reuses stacks by call path while keeping timestamps and span IDs per sample', () => {
    function leftCaller() {
      busyWork();
    }
    function rightCaller() {
      busyWork();
    }

    const handle = start();
    for (const context of [firstContext, secondContext]) {
      manager.with(context, leftCaller);
      manager.with(context, rightCaller);
    }
    const profile = extension.collect(handle)!;
    for (const caller of [leftCaller, rightCaller]) {
      const samples = profile.stacktraces.filter(({ stacktrace }) =>
        stacktrace.some((frame) => frame[1] === caller.name)
      );
      const firstByStack = new Map(
        samples
          .filter((s) => s.traceId?.toString('hex') === firstSpan.traceId)
          .map((s) => [s.stacktrace, s])
      );
      const second = samples.find(
        (s) =>
          s.traceId?.toString('hex') === secondSpan.traceId &&
          firstByStack.has(s.stacktrace)
      );
      assert.ok(
        second,
        `Expected both spans to reuse the stack in ${caller.name}`
      );
      const first = firstByStack.get(second.stacktrace)!;
      assertIds(first, firstSpan);
      assertIds(second, secondSpan);
      assert.notEqual(first.timestamp, second.timestamp);
    }
  });

  it('drains collections and restarts a stopped handle without stale samples', () => {
    const handle = start();
    manager.with(firstContext, function beforeCollection() {
      busyWork();
    });
    assertSamples(extension.collect(handle)!, 'beforeCollection', firstSpan);
    manager.with(secondContext, function afterCollection() {
      busyWork();
    });
    const second = extension.collect(handle)!;
    assertSamples(second, 'afterCollection', secondSpan);
    assert.ok(
      !second.stacktraces.some(({ stacktrace }) =>
        stacktrace.some((frame) => frame[1] === 'beforeCollection')
      )
    );
    assert.ok(extension.stop(handle));
    assert.equal(extension.stop(handle), null);
    assert.equal(extension.collect(handle), null);

    assert.equal(start({ samplingIntervalMicroseconds: 2000 }), handle);
    assert.equal(extension.startCpuProfiler(handle), false);
    manager.with(firstContext, function afterRestart() {
      busyWork();
    });
    assertSamples(extension.stop(handle)!, 'afterRestart', firstSpan);
    assert.equal(extension.startCpuProfiler(handle), true);
    manager.with(secondContext, function afterHandleRestart() {
      busyWork();
    });
    assertSamples(extension.stop(handle)!, 'afterHandleRestart', secondSpan);
  });

  it('disables and re-enables context sampling while the profiler stays active', () => {
    const handle = start();
    manager.with(firstContext, function beforeManagerDisable() {
      busyWork();
    });
    manager.disable();
    try {
      (function whileManagerDisabled() {
        busyWork();
      })();
    } finally {
      manager.enable();
    }
    // Reuse the same Context so this exercises its cached native token after
    // storage registration is cleared and installed again.
    manager.with(firstContext, function afterManagerEnable() {
      busyWork();
    });
    manager.with(secondContext, function anotherContextAfterEnable() {
      busyWork();
    });
    const profile = extension.stop(handle)!;
    assertSamples(profile, 'beforeManagerDisable', firstSpan);
    assertSamples(profile, 'whileManagerDisabled');
    assertSamples(profile, 'afterManagerEnable', firstSpan);
    assertSamples(profile, 'anotherContextAfterEnable', secondSpan);
  });

  it('sizes buffers for delayed collection and a faster peer joining mid-window', () => {
    // Reservations include all named handles, so start with an empty registry.
    runFixture('signal_sampling_capacity.ts');
  });

  it('keeps continuous stacks when inspector sampling exhausts the context buffer', () => {
    runFixture('signal_sampling_inspector.ts');
  });

  it('collects and stops concurrent profilers with different intervals independently', (t) => {
    const fast = start({ onlyFilteredStacktraces: true });
    selectTrace(t, fast, firstSpan.traceId);
    const slow = start({ samplingIntervalMicroseconds: 20_000 });
    manager.with(firstContext, function concurrentProfilerWork() {
      for (let i = 0; i < 4; i++) busyWork();
    });
    extension.getOrCreateCpuProfiler({
      name: 'continuous',
      samplingIntervalMicroseconds: 10_000,
    });
    const fastProfile = extension.stop(fast)!;
    const slowProfile = extension.collect(slow)!;
    assert.equal(fastProfile.samplingIntervalMicroseconds, 1_000);
    assert.equal(slowProfile.samplingIntervalMicroseconds, 20_000);
    assertSamples(fastProfile, 'concurrentProfilerWork', firstSpan);
    assertSamples(slowProfile, 'concurrentProfilerWork', firstSpan);
    const matchingCount = (profile: CpuProfile) =>
      profile.stacktraces.filter(({ stacktrace }) =>
        stacktrace.some((frame) => frame[1] === 'concurrentProfilerWork')
      ).length;
    assert.ok(
      matchingCount(fastProfile) > matchingCount(slowProfile),
      'The 1 ms profiler must capture more work samples than the 20 ms profiler'
    );
    manager.with(secondContext, function remainingProfilerWork() {
      busyWork();
      busyWork();
    });
    const remaining = extension.stop(slow)!;
    assert.equal(remaining.samplingIntervalMicroseconds, 10_000);
    assertSamples(remaining, 'remainingProfilerWork', secondSpan);
    assert.ok(
      !remaining.stacktraces.some(({ stacktrace }) =>
        stacktrace.some((frame) => frame[1] === 'concurrentProfilerWork')
      ),
      'Collecting the slow profiler must drain its previous samples'
    );
    assert.equal(extension.collect(fast), null);
  });

  it('distinguishes colliding trace IDs and keeps samples captured before filter removal', () => {
    // Both XXH3 hashes have the same low 32 bits used by khash (0x12821fc5).
    const included = {
      ...firstSpan,
      traceId: '0123456789abcdef012345670001f119',
    };
    const excluded = {
      ...secondSpan,
      traceId: '0123456789abcdef012345670002ae85',
    };
    const includedContext = trace.setSpanContext(ROOT_CONTEXT, included);
    const excludedContext = trace.setSpanContext(ROOT_CONTEXT, excluded);
    const handle = start({ onlyFilteredStacktraces: true });
    extension.addTraceIdFilter(handle, excluded.traceId);
    extension.addTraceIdFilter(handle, included.traceId);
    extension.removeTraceIdFilter(handle, excluded.traceId);
    manager.with(includedContext, function acceptedWork() {
      busyWork();
    });
    manager.with(excludedContext, function excludedWork() {
      busyWork();
    });
    extension.removeTraceIdFilter(handle, included.traceId);
    manager.with(includedContext, function removedFilterWork() {
      busyWork();
    });
    const profile = extension.stop(handle)!;
    assertSamples(profile, 'acceptedWork', included);
    for (const sample of profile.stacktraces) assertIds(sample, included);
    assert.ok(
      !profile.stacktraces.some(({ stacktrace }) =>
        stacktrace.some((frame) =>
          ['excludedWork', 'removedFilterWork'].includes(frame[1] as string)
        )
      )
    );
  });

  it('works without createHook and cleans up an active sampler at process exit', () => {
    const output = runFixture('signal_sampling_exit.ts');
    assert.match(output, /signal sampling completed without hooks/);
  });

  it('preserves application changes to the SIGPROF handler across stop and collection', (t) => {
    if (process.platform === 'darwin') {
      const addon = buildSignalTestAddon(t);
      if (!addon) return;
      runFixture('signal_sampling_handler.ts', [], [addon]);
    } else {
      runFixture('signal_sampling_handler.ts');
    }
  });

  it('forwards profiler signals on threads created before and after addon loading', () => {
    const output = runFixture('signal_sampling_existing_threads.ts');
    assert.match(
      output,
      /signal sampling forwarded profiler signals across existing and new threads/
    );
  });

  it('survives repeated GC and ignores modified JavaScript lookup methods', () => {
    const output = runFixture('signal_sampling_safety.ts', ['--expose-gc']);
    assert.match(output, /signal sampling safety checks completed/);
  });

  it('retains captured labels after the owning context is garbage collected', () => {
    const output = runFixture('signal_sampling_weak_owner.ts', ['--expose-gc']);
    assert.match(output, /captured labels survived context collection/);
  });

  it('reuses a slot past 32,767 registrations while a saved frame keeps its own slot', () => {
    runFixture('signal_token_lifetime.ts', ['--expose-gc']);
  });

  it(
    'rejects the legacy AsyncLocalStorage implementation',
    {
      skip: !process.allowedNodeEnvironmentFlags.has(
        '--no-async-context-frame'
      ),
    },
    () => {
      const output = runFixture(
        'signal_sampling_safety.ts',
        ['--no-async-context-frame'],
        ['--expect-unsupported']
      );
      assert.match(output, /legacy AsyncLocalStorage rejected/);
    }
  );
});
