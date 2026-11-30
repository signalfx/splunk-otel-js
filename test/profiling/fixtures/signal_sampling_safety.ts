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
import { AsyncLocalStorage } from 'node:async_hooks';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type { SignalSamplingExtension } from '../../../src/profiling/types';
import { assertFunctionSamples } from '../signal_sampling_assertions';

const extension: SignalSamplingExtension =
  require('../../../src/native_ext').signalSampling;

if (process.argv.includes('--expect-unsupported')) {
  assert.throws(
    () => new SigprofProfilingContextManager(),
    /AsyncContextFrame/
  );
  console.log('legacy AsyncLocalStorage rejected');
} else {
  const gc = global.gc;
  assert.ok(gc, 'Run this fixture with --expose-gc');
  const manager = new SigprofProfilingContextManager().enable();
  const handle = extension.start({
    name: 'signal-sampling-safety',
    samplingIntervalMicroseconds: 500,
  });
  const expected = {
    traceId: '11111111111111111111111111111111',
    spanId: 'aaaaaaaaaaaaaaaa',
    traceFlags: 1,
  };
  const traced = trace.setSpanContext(ROOT_CONTEXT, expected);

  function beforeCollections() {
    const end = performance.now() + 60;
    while (performance.now() < end) {}
  }

  function afterCollections() {
    const end = performance.now() + 60;
    while (performance.now() < end) {}
  }

  manager.with(traced, () => {
    beforeCollections();
    const retained = [];
    for (let cycle = 0; cycle < 12; cycle++) {
      // Exercise relocation of AsyncContextFrame maps and temporary Context
      // owners, not just unrelated allocations while one frame stays fixed.
      const unrelated = new AsyncLocalStorage<number>();
      unrelated.run(cycle + 1, () => {
        const temporary = trace.setSpanContext(ROOT_CONTEXT, {
          ...expected,
          spanId: (cycle + 1).toString(16).padStart(16, '0'),
        });
        manager.with(temporary, () => {
          for (let i = 0; i < 10_000; i++) {
            retained[i] = { cycle, text: `${i}`.repeat(40) };
          }
          gc();
        });
      });
      unrelated.disable();
      gc();
    }
    afterCollections();

    const methods = {
      mapGet: Map.prototype.get,
      mapEntries: Map.prototype.entries,
      mapIterator: Map.prototype[Symbol.iterator],
      arrayIterator: Array.prototype[Symbol.iterator],
      prepareStackTrace: Object.getOwnPropertyDescriptor(
        Error,
        'prepareStackTrace'
      ),
    };
    const unexpectedCall = () => {
      throw new Error('Signal sampler invoked JavaScript during sampling');
    };
    try {
      Map.prototype.get = unexpectedCall;
      Map.prototype.entries = unexpectedCall;
      Map.prototype[Symbol.iterator] = unexpectedCall;
      Array.prototype[Symbol.iterator] = unexpectedCall;
      Error.prepareStackTrace = unexpectedCall;
      (function modifiedMethodsWork() {
        const end = performance.now() + 100;
        while (performance.now() < end) {}
      })();
    } finally {
      Map.prototype.get = methods.mapGet;
      Map.prototype.entries = methods.mapEntries;
      Map.prototype[Symbol.iterator] = methods.mapIterator;
      Array.prototype[Symbol.iterator] = methods.arrayIterator;
      if (methods.prepareStackTrace) {
        Object.defineProperty(
          Error,
          'prepareStackTrace',
          methods.prepareStackTrace
        );
      } else {
        Reflect.deleteProperty(Error, 'prepareStackTrace');
      }
    }
    assert.equal(retained.length, 10_000);
  });

  const profile = extension.stop(handle);
  assert.ok(profile);
  // GC samples may intentionally be unattributed; correctness here concerns
  // normal JavaScript execution before and after relocation and hook changes.
  for (const name of [
    'beforeCollections',
    'afterCollections',
    'modifiedMethodsWork',
  ]) {
    assertFunctionSamples(profile.stacktraces, name, expected);
  }
  manager.disable();
  console.log('signal sampling safety checks completed');
}
