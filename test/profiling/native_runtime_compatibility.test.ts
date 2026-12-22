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

import { diag } from '@opentelemetry/api';
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { it } from 'node:test';
import type { TestContext } from 'node:test';
import { loadExtension, noopExtension } from '../../src/profiling';

const Module = require('node:module');
const nativeModule = require.resolve('../../src/native_ext');
const layoutFlags = [
  'v8_enable_pointer_compression',
  'v8_enable_sandbox',
  'v8_enable_map_packing',
] as const;

function samplerHarness(t: TestContext) {
  const originalConfig = process.config;
  const configDescriptor = Object.getOwnPropertyDescriptor(process, 'config')!;
  const platformDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'platform'
  )!;
  const versionDescriptor = Object.getOwnPropertyDescriptor(
    process.versions,
    'node'
  )!;
  const cachedNativeModule = require.cache[nativeModule];
  const previousSampler = process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
  const originalLoad = Module._load;
  let nativeSignalSupported = true;
  const addon = {
    profiling: noopExtension(),
    contextSampling: {
      ...noopExtension(),
      setContextStorage: t.mock.fn(),
    },
    signalSampling: {
      ...noopExtension(),
      isSupported: t.mock.fn(() => nativeSignalSupported),
      setContextStorage: t.mock.fn(),
      clearContextStorage: t.mock.fn(),
      registerContext: t.mock.fn(() => ({})),
    },
  };
  const info = t.mock.method(diag, 'info', () => {});
  const resolvedRoots: string[] = [];
  let binaryLoads = 0;

  // Exercise JavaScript routing only. The stub does not demonstrate that a
  // native binary built for one V8 layout can execute on a different layout.
  t.mock.method(
    Module,
    '_load',
    function (this: unknown, request: string, ...args: unknown[]) {
      if (request === 'node-gyp-build') {
        return (root: string) => {
          resolvedRoots.push(root);
          return addon;
        };
      }
      return Reflect.apply(originalLoad, this, [request, ...args]);
    }
  );
  const nativeLoader: Pick<NodeJS.RequireExtensions, '.node'> =
    require.extensions;
  t.mock.method(nativeLoader, '.node', () => {
    binaryLoads++;
    throw new Error(
      'A real native binary must never load under mocked V8 flags'
    );
  });
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: 'linux',
  });
  Object.defineProperty(process.versions, 'node', {
    configurable: true,
    value: '24.0.0',
  });
  t.after(() => {
    Object.defineProperty(process, 'config', configDescriptor);
    Object.defineProperty(process, 'platform', platformDescriptor);
    Object.defineProperty(process.versions, 'node', versionDescriptor);
    if (cachedNativeModule === undefined) delete require.cache[nativeModule];
    else require.cache[nativeModule] = cachedNativeModule;
    if (previousSampler === undefined)
      delete process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
    else process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = previousSampler;
    assert.equal(binaryLoads, 0);
  });

  function configure(overrides: Record<string, unknown>, sampler?: string) {
    const variables: Record<string, unknown> = { ...originalConfig.variables };
    for (const flag of layoutFlags) delete variables[flag];
    Object.assign(variables, overrides);
    // Node freezes process.config deeply; replace and later restore its
    // descriptor instead of mutating the runtime's real build configuration.
    Object.defineProperty(process, 'config', {
      configurable: true,
      value: Object.freeze({
        ...originalConfig,
        variables: Object.freeze(variables),
      }),
    });
    if (sampler === undefined)
      delete process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
    else process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = sampler;
    delete require.cache[nativeModule];
    info.mock.resetCalls();
    addon.signalSampling.isSupported.mock.resetCalls();
  }

  function assertFallback(flags: string[] = [], expectedProbes?: number) {
    assert.strictEqual(loadExtension(), addon.contextSampling);
    const messages = info.mock.calls.map(({ arguments: args }) =>
      args.map(String).join(' ')
    );
    assert.ok(
      messages.some(
        (message) =>
          message.includes('v8_interrupt') &&
          flags.every((flag) => message.includes(flag))
      ),
      `Expected an informational interrupt fallback diagnostic mentioning ${flags.join(', ')}; received ${JSON.stringify(messages)}`
    );
    if (expectedProbes !== undefined)
      assert.equal(
        addon.signalSampling.isSupported.mock.callCount(),
        expectedProbes
      );
  }

  return {
    addon,
    info,
    configure,
    assertFallback,
    setNativeSignalSupported(value: boolean) {
      nativeSignalSupported = value;
    },
    assertSharedLoader() {
      assert.strictEqual(require(nativeModule), addon);
      assert.ok(resolvedRoots.length > 0);
      assert.deepEqual(
        resolvedRoots,
        Array(resolvedRoots.length).fill(resolve(__dirname, '../..'))
      );
      assert.equal(binaryLoads, 0);
      assert.equal(addon.signalSampling.setContextStorage.mock.callCount(), 0);
      assert.equal(
        addon.signalSampling.clearContextStorage.mock.callCount(),
        0
      );
      assert.equal(addon.signalSampling.registerContext.mock.callCount(), 0);
    },
  };
}

for (const flag of layoutFlags) {
  it(`falls back from automatic or requested SIGPROF when ${flag} is enabled`, (t) => {
    const harness = samplerHarness(t);
    for (const value of [1, true, '1']) {
      for (const sampler of [undefined, 'SIGNAL']) {
        harness.configure({ [flag]: value }, sampler);
        harness.assertFallback([flag], 0);
        harness.assertSharedLoader();
      }
    }
  });
}

it('reports all incompatible layout flags when falling back to interrupts', (t) => {
  const harness = samplerHarness(t);
  harness.configure(
    Object.fromEntries(layoutFlags.map((flag) => [flag, true]))
  );
  harness.assertFallback([...layoutFlags], 0);
});

it('selects SIGPROF for missing and explicitly disabled layout flags', (t) => {
  const harness = samplerHarness(t);
  const configurations = [
    {},
    ...[undefined, 0, false, '0'].map((value) =>
      Object.fromEntries(layoutFlags.map((flag) => [flag, value]))
    ),
  ];
  for (const configuration of configurations) {
    for (const sampler of [undefined, 'SIGNAL']) {
      harness.configure(configuration, sampler);
      assert.strictEqual(loadExtension(), harness.addon.signalSampling);
      assert.equal(
        harness.addon.signalSampling.isSupported.mock.callCount(),
        1
      );
      assert.equal(harness.info.mock.callCount(), 0);
      harness.assertSharedLoader();
    }
  }
});

it('falls back conservatively for unrecognized layout flag values', (t) => {
  const harness = samplerHarness(t);
  for (const flag of layoutFlags) {
    for (const value of ['true', 'false', '', 2, -1, null, {}, [], NaN]) {
      harness.configure({ [flag]: value });
      harness.assertFallback([flag], 0);
    }
  }
});

it('falls back with an informational diagnostic when the native signal capability is false', (t) => {
  const harness = samplerHarness(t);
  harness.setNativeSignalSupported(false);
  for (const sampler of [undefined, 'SIGNAL']) {
    harness.configure({}, sampler);
    harness.assertFallback([], 1);
  }
});

it('falls back when a signal backend is missing a required context operation', (t) => {
  const harness = samplerHarness(t);
  for (const method of [
    'setContextStorage',
    'clearContextStorage',
    'registerContext',
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(
      harness.addon.signalSampling,
      method
    )!;
    try {
      Object.defineProperty(harness.addon.signalSampling, method, {
        configurable: true,
        value: undefined,
      });
      for (const sampler of [undefined, 'SIGNAL']) {
        harness.configure({}, sampler);
        harness.assertFallback();
      }
    } finally {
      Object.defineProperty(harness.addon.signalSampling, method, descriptor);
    }
  }
});

it('preserves explicit compatibility and V8 interrupt selection regardless of SIGPROF layout restrictions', (t) => {
  const harness = samplerHarness(t);
  for (const [sampler, extension] of [
    ['compatibility', harness.addon.profiling],
    ['v8_interrupt', harness.addon.contextSampling],
  ] as const) {
    harness.configure(
      Object.fromEntries(layoutFlags.map((flag) => [flag, true])),
      sampler
    );
    assert.strictEqual(loadExtension(), extension);
    assert.equal(harness.addon.signalSampling.isSupported.mock.callCount(), 0);
    assert.equal(harness.info.mock.callCount(), 0);
    harness.assertSharedLoader();
  }
});

it('allows the shared loader to expose other backends when SIGPROF layout flags are enabled', (t) => {
  const harness = samplerHarness(t);
  harness.configure(
    Object.fromEntries(layoutFlags.map((flag) => [flag, true]))
  );
  harness.assertSharedLoader();
  assert.equal(harness.addon.signalSampling.isSupported.mock.callCount(), 0);
  assert.equal(harness.info.mock.callCount(), 0);
});

it('falls back to compatibility sampling when SIGNAL is requested on Node before 24', (t) => {
  const harness = samplerHarness(t);
  harness.configure({}, 'SIGNAL');
  Object.defineProperty(process.versions, 'node', {
    configurable: true,
    value: '22.0.0',
  });
  assert.strictEqual(loadExtension(), harness.addon.profiling);
  assert.equal(harness.addon.signalSampling.isSupported.mock.callCount(), 0);
  assert.ok(
    harness.info.mock.calls.some(({ arguments: args }) =>
      args.map(String).join(' ').includes('compatibility')
    )
  );
});
