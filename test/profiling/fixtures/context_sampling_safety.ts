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
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { V8InterruptProfilingContextManager } from '../../../src/profiling/V8InterruptProfilingContextManager';
import type {
  ContextSamplingExtension,
  ProfilingStacktrace,
} from '../../../src/profiling/types';
import { runForCpuTime, spinForSampling } from '../integer_workload';

const extension: ContextSamplingExtension =
  require('../../../src/native_ext').contextSampling;

if (process.argv.includes('--expect-unsupported')) {
  assert.throws(
    () => new V8InterruptProfilingContextManager(),
    /AsyncContextFrame/
  );
  console.log('legacy AsyncLocalStorage rejected');
} else {
  const gc = global.gc;
  assert.ok(gc, 'Run this fixture with --expose-gc');
  const manager = new V8InterruptProfilingContextManager().enable();
  const spanContext = {
    traceId: '11111111111111111111111111111111',
    spanId: 'aaaaaaaaaaaaaaaa',
    traceFlags: 1,
  };
  const handle = extension.start({
    name: 'context-sampling-safety',
    samplingIntervalMicroseconds: 1000,
  });

  manager.with(trace.setSpanContext(ROOT_CONTEXT, spanContext), () => {
    (function allocatingWork() {
      const retained = [];
      let batch = 0;
      runForCpuTime(process.platform === 'win32' ? 300 : 200, () => {
        for (let i = 0; i < 1000; i++) {
          retained[i] = { value: `${batch}-${i}`.repeat(100) };
        }
        if (++batch % 10 === 0) gc();
      });
      assert.ok(retained.length > 0);
    })();

    // Install throwing methods only during a synchronous busy window: any
    // lookup performed by the sampler must avoid executing user JavaScript.
    const mapGet = Map.prototype.get;
    const mapEntries = Map.prototype.entries;
    const mapIterator = Map.prototype[Symbol.iterator];
    const arrayIterator = Array.prototype[Symbol.iterator];
    const arrayIndex = Object.getOwnPropertyDescriptor(Array.prototype, '0');
    const prepareStackTrace = Object.getOwnPropertyDescriptor(
      Error,
      'prepareStackTrace'
    );
    const unexpectedCall = () => {
      throw new Error('Sampler invoked a modified built-in method');
    };
    try {
      Map.prototype.get = unexpectedCall;
      Map.prototype.entries = unexpectedCall;
      Map.prototype[Symbol.iterator] = unexpectedCall;
      Array.prototype[Symbol.iterator] = unexpectedCall;
      Error.prepareStackTrace = unexpectedCall;
      Object.defineProperty(Array.prototype, '0', {
        configurable: true,
        get: unexpectedCall,
      });
      (function modifiedPrototypeWork() {
        spinForSampling(100);
      })();
    } finally {
      if (arrayIndex) Object.defineProperty(Array.prototype, '0', arrayIndex);
      else delete Array.prototype[0];
      if (prepareStackTrace)
        Object.defineProperty(Error, 'prepareStackTrace', prepareStackTrace);
      else Reflect.deleteProperty(Error, 'prepareStackTrace');
      Map.prototype.get = mapGet;
      Map.prototype.entries = mapEntries;
      Map.prototype[Symbol.iterator] = mapIterator;
      Array.prototype[Symbol.iterator] = arrayIterator;
    }
  });

  const profile = extension.stop(handle);
  assert.ok(profile);
  for (const functionName of ['allocatingWork', 'modifiedPrototypeWork']) {
    const samples: ProfilingStacktrace[] = profile.stacktraces.filter(
      ({ stacktrace }) => stacktrace.some((frame) => frame[1] === functionName)
    );
    assert.ok(samples.length > 0, `No samples captured in ${functionName}`);
    for (const sample of samples) {
      assert.equal(sample.traceId?.toString('hex'), spanContext.traceId);
      assert.equal(sample.spanId?.toString('hex'), spanContext.spanId);
    }
  }
  manager.disable();
  console.log('context sampling safety checks completed');
}
