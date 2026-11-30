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

/// <reference lib="es2021.weakref" />

import { strict as assert } from 'node:assert';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type { SignalSamplingExtension } from '../../../src/profiling/types';
import { assertFunctionSamples } from '../signal_sampling_assertions';

const extension: SignalSamplingExtension =
  require('../../../src/native_ext').signalSampling;
const manager = new SigprofProfilingContextManager().enable();
const first = {
  traceId: '11111111111111111111111111111111',
  spanId: 'aaaaaaaaaaaaaaaa',
  traceFlags: 1,
};
const second = {
  traceId: '22222222222222222222222222222222',
  spanId: 'bbbbbbbbbbbbbbbb',
  traceFlags: 1,
};

function captureTemporaryContext() {
  const owner = trace.setSpanContext(ROOT_CONTEXT, first);
  const weakOwner = new WeakRef(owner);
  manager.with(owner, function temporaryOwnerWork() {
    const end = performance.now() + 100;
    while (performance.now() < end) {}
  });
  return weakOwner;
}

function nextTurn() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

async function main() {
  const gc = global.gc;
  assert.ok(gc, 'Run this fixture with --expose-gc');
  const handle = extension.start({
    name: 'signal-sampling-weak-owner',
    samplingIntervalMicroseconds: 1000,
  });
  try {
    const weakOwner = captureTemporaryContext();
    // A WeakRef keeps its target alive until the end of the current job.
    // Leave that job before forcing GC, including after an unsuccessful deref.
    await nextTurn();
    for (let attempt = 0; attempt < 20; attempt++) {
      gc();
      await nextTurn();
      if (weakOwner.deref() === undefined) break;
      await nextTurn();
    }
    assert.equal(
      weakOwner.deref(),
      undefined,
      'The native token registry must not strongly retain the Context owner'
    );

    // Register a different context after the old owner was reclaimed. Pending
    // samples must retain their original labels even if registry storage is reused.
    manager.with(
      trace.setSpanContext(ROOT_CONTEXT, second),
      function afterOwnerCollection() {
        const end = performance.now() + 100;
        while (performance.now() < end) {}
      }
    );
    const profile = extension.stop(handle);
    assert.ok(profile);
    for (const [name, expected] of [
      ['temporaryOwnerWork', first],
      ['afterOwnerCollection', second],
    ] as const) {
      assertFunctionSamples(profile.stacktraces, name, expected);
    }
    console.log('captured labels survived context collection');
  } finally {
    extension.stop(handle);
    manager.disable();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
