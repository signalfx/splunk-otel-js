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
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { context, diag } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  ensureProfilingContextManager,
  isProfilingContextManagerSet,
  loadExtension,
} from '../../src/profiling';
import { SpanActivationRecordingContextManager } from '../../src/profiling/compatibility/SpanActivationRecordingContextManager';

// Resolve the host binary before mocking platform and version. These tests
// verify routing; they do not claim to run native code on another OS or ABI.
const nativeAddon = require('../../src/native_ext');
const samplerVariable = 'SPLUNK_PROFILER_CONTEXT_SAMPLER';
const missingSamplesExitCode = 2;

describe('profiling context sampler selection', () => {
  let platform: PropertyDescriptor;
  let nodeVersion: PropertyDescriptor;
  let capability: PropertyDescriptor;
  let previousSampler: string | undefined;
  let errors: string[];

  function assertUnavailable(expected: RegExp) {
    const count = errors.length;
    assert.strictEqual(loadExtension(), undefined);
    assert.equal(errors.length, count + 1);
    assert.match(errors[count], expected);
  }

  function runtime(
    node: number,
    os: NodeJS.Platform,
    signalSupported: boolean
  ) {
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: os,
    });
    Object.defineProperty(process.versions, 'node', {
      configurable: true,
      value: `${node}.0.0`,
    });
    Object.defineProperty(nativeAddon.signalSampling, 'isSupported', {
      configurable: true,
      value: () => signalSupported,
    });
  }

  beforeEach((t) => {
    errors = [];
    t.mock.method(diag, 'error', (...args: unknown[]) =>
      errors.push(args.join(' '))
    );
    platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    nodeVersion = Object.getOwnPropertyDescriptor(process.versions, 'node')!;
    capability = Object.getOwnPropertyDescriptor(
      nativeAddon.signalSampling,
      'isSupported'
    )!;
    previousSampler = process.env[samplerVariable];
    delete process.env[samplerVariable];
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process.versions, 'node', nodeVersion);
    Object.defineProperty(
      nativeAddon.signalSampling,
      'isSupported',
      capability
    );
    if (previousSampler === undefined) delete process.env[samplerVariable];
    else process.env[samplerVariable] = previousSampler;
  });

  for (const [node, os, supported, backend] of [
    [18, 'linux', true, 'profiling'],
    [22, 'linux', true, 'profiling'],
    [22, 'win32', false, 'profiling'],
    [22, 'darwin', true, 'profiling'],
    [24, 'linux', true, 'signalSampling'],
    [24, 'linux', false, 'contextSampling'],
    [24, 'win32', true, 'contextSampling'],
    [24, 'darwin', true, 'signalSampling'],
    [24, 'darwin', false, 'contextSampling'],
    [25, 'linux', true, 'signalSampling'],
    [25, 'linux', false, 'contextSampling'],
    [25, 'darwin', true, 'signalSampling'],
    [25, 'darwin', false, 'contextSampling'],
    [26, 'linux', true, 'signalSampling'],
    [26, 'linux', false, 'contextSampling'],
    [26, 'darwin', true, 'signalSampling'],
    [26, 'darwin', false, 'contextSampling'],
    [27, 'linux', false, 'contextSampling'],
  ] as const) {
    it(`automatically selects ${backend} on Node ${node} ${os} (signal support: ${supported})`, () => {
      runtime(node, os, supported);
      assert.strictEqual(loadExtension(), nativeAddon[backend]);
    });
  }

  for (const [override, backend] of [
    ['compatibility', 'profiling'],
    ['v8_interrupt', 'contextSampling'],
    ['SIGNAL', 'signalSampling'],
    ['  COMPATIBILITY ', 'profiling'],
    [' V8_INTERRUPT\t', 'contextSampling'],
    [' signal ', 'signalSampling'],
  ] as const) {
    it(`honors the ${JSON.stringify(override)} override on supported Linux and macOS runtimes`, () => {
      process.env[samplerVariable] = override;
      for (const node of [24, 25, 26]) {
        for (const os of ['linux', 'darwin'] as const) {
          runtime(node, os, true);
          assert.strictEqual(loadExtension(), nativeAddon[backend]);
        }
      }
    });
  }

  it('does not probe signal capabilities for explicit compatibility or v8_interrupt', () => {
    runtime(24, 'linux', true);
    Object.defineProperty(nativeAddon.signalSampling, 'isSupported', {
      configurable: true,
      value: () => {
        throw new Error('Signal capability must not be queried');
      },
    });
    process.env[samplerVariable] = 'compatibility';
    assert.strictEqual(loadExtension(), nativeAddon.profiling);
    process.env[samplerVariable] = 'v8_interrupt';
    assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
  });

  it('disables its own hooks when another context manager is already registered', (t) => {
    const owner = new AsyncLocalStorageContextManager().enable();
    assert.equal(context.setGlobalContextManager(owner), true);
    t.after(() => context.disable());
    const disabled = t.mock.method(
      SpanActivationRecordingContextManager.prototype,
      'disable'
    );
    process.env[samplerVariable] = 'compatibility';
    assert.equal(ensureProfilingContextManager(), undefined);
    assert.equal(isProfilingContextManagerSet(), false);
    assert.equal(disabled.mock.callCount(), 1);
    assert.equal(context['_getContextManager'](), owner);
    assert.ok(
      errors.some((message) =>
        message.includes('compatibility sampling requires its context manager')
      )
    );
  });

  it('allows compatibility on older Node and unsupported signal platforms', () => {
    process.env[samplerVariable] = 'compatibility';
    for (const node of [22, 24, 25, 26]) {
      for (const os of ['linux', 'win32', 'darwin'] as const) {
        runtime(node, os, false);
        assert.strictEqual(loadExtension(), nativeAddon.profiling);
      }
    }
  });

  it('allows v8_interrupt on Node 24–26 Windows and macOS', () => {
    process.env[samplerVariable] = 'v8_interrupt';
    for (const node of [24, 25, 26]) {
      for (const os of ['win32', 'darwin'] as const) {
        runtime(node, os, false);
        assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
      }
    }
  });

  it('rejects v8_interrupt on Node versions before 24', () => {
    runtime(22, 'linux', false);
    process.env[samplerVariable] = 'v8_interrupt';
    assertUnavailable(
      /v8_interrupt sampling was requested.*Node\.js 24 or newer/
    );
  });

  it('falls back from explicit SIGNAL when the runtime cannot support it', () => {
    process.env[samplerVariable] = 'SIGNAL';
    for (const [node, os, supported] of [
      [22, 'linux', true],
      [24, 'linux', false],
      [24, 'win32', true],
      [24, 'darwin', false],
      [25, 'linux', false],
      [26, 'linux', false],
      [27, 'linux', false],
    ] as const) {
      runtime(node, os, supported);
      assert.strictEqual(
        loadExtension(),
        node < 24 ? nativeAddon.profiling : nativeAddon.contextSampling
      );
    }
  });

  it('treats empty and whitespace overrides as automatic selection', () => {
    for (const value of ['', ' \t\n ']) {
      process.env[samplerVariable] = value;
      runtime(22, 'linux', true);
      assert.strictEqual(loadExtension(), nativeAddon.profiling);
      runtime(24, 'linux', true);
      assert.strictEqual(loadExtension(), nativeAddon.signalSampling);
      runtime(24, 'win32', false);
      assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
    }
  });

  it('rejects unknown overrides with the variable name and supported values', () => {
    for (const value of [
      'AUTO',
      'CONTEXT',
      'true',
      'SIGPROF',
      'LEGACY',
      'INTERRUPT',
    ]) {
      process.env[samplerVariable] = value;
      assertUnavailable(
        /SPLUNK_PROFILER_CONTEXT_SAMPLER.*compatibility, v8_interrupt, or signal/
      );
    }
  });

  it('uses interrupts automatically if the native capability method is absent', () => {
    runtime(24, 'linux', true);
    delete nativeAddon.signalSampling.isSupported;
    assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
    process.env[samplerVariable] = 'SIGNAL';
    assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
  });

  it('falls back for missing SIGNAL but rejects missing explicitly requested compatibility or v8_interrupt backends', () => {
    runtime(24, 'linux', true);
    for (const [override, backend] of [
      ['compatibility', 'profiling'],
      ['v8_interrupt', 'contextSampling'],
      ['SIGNAL', 'signalSampling'],
    ] as const) {
      runtime(24, 'linux', true);
      const descriptor = Object.getOwnPropertyDescriptor(nativeAddon, backend)!;
      try {
        Object.defineProperty(nativeAddon, backend, {
          configurable: true,
          value: undefined,
        });
        process.env[samplerVariable] = override;
        if (backend === 'signalSampling') {
          assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
        } else {
          assertUnavailable(/sampling was requested but could not be loaded/);
        }
        delete process.env[samplerVariable];
        if (backend === 'signalSampling') {
          assert.strictEqual(loadExtension(), nativeAddon.contextSampling);
        } else {
          runtime(backend === 'profiling' ? 22 : 24, 'linux', false);
          assert.strictEqual(loadExtension(), undefined);
        }
      } finally {
        Object.defineProperty(nativeAddon, backend, descriptor);
      }
    }
  });

  it('reports the requested SIGNAL mode if its interrupt fallback is also unavailable', () => {
    runtime(24, 'linux', false);
    process.env[samplerVariable] = 'SIGNAL';
    const descriptor = Object.getOwnPropertyDescriptor(
      nativeAddon,
      'contextSampling'
    )!;
    try {
      delete nativeAddon.contextSampling;
      assertUnavailable(
        /signal sampling was requested.*does not support v8_interrupt sampling/
      );
    } finally {
      Object.defineProperty(nativeAddon, 'contextSampling', descriptor);
    }
  });
});

for (const platform of ['win32', 'darwin', 'linux']) {
  it(
    `exports correlated continuous and snapshot profiles through the automatic ${platform} interrupt fallback without async hooks`,
    { skip: Number(process.versions.node.split('.')[0]) < 24 },
    () => {
      const runFixture = () => {
        const result = spawnSync(
          process.execPath,
          [
            '--require',
            require.resolve('ts-node/register/transpile-only'),
            join(__dirname, 'fixtures/automatic_sampling_fallback.ts'),
            platform,
          ],
          { encoding: 'utf8', timeout: 20_000, env: { ...process.env } }
        );
        assert.ifError(result.error);
        return result;
      };
      let result = runFixture();
      if (result.status === missingSamplesExitCode) result = runFixture();
      assert.equal(
        result.status,
        0,
        result.stderr.trim() ||
          `Fallback fixture exited with ${result.signal ?? result.status}`
      );
      assert.ok(
        result.stdout.includes(
          `${platform} automatic interrupt fallback exported correlated samples`
        )
      );
    }
  );
}
