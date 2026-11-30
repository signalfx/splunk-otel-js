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

import './async_local_storage_only';
import { strict as assert } from 'node:assert';
import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type { SignalSamplingExtension } from '../../../src/profiling/types';
import { assertFunctionSamples } from '../signal_sampling_assertions';

const extension: SignalSamplingExtension =
  require('../../../src/native_ext').signalSampling;
const manager = new SigprofProfilingContextManager().enable();
const expected = {
  traceId: '11111111111111111111111111111111',
  spanId: 'aaaaaaaaaaaaaaaa',
  traceFlags: 1,
};
const handle = extension.start({
  name: 'signal-sampling-natural-exit',
  samplingIntervalMicroseconds: 1000,
});

manager
  .with(trace.setSpanContext(ROOT_CONTEXT, expected), async () => {
    await Promise.resolve();
    await new Promise<void>((resolve) => process.nextTick(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    (function hookFreeWork() {
      const end = performance.now() + 100;
      while (performance.now() < end) {}
    })();
    const profile = extension.collect(handle);
    assert.ok(profile);
    assertFunctionSamples(profile.stacktraces, 'hookFreeWork', expected);
    // Leave the native sampler active. Normal exit must clean up its sampling
    // thread and signal state without needing process.exit() or stop().
    console.log('signal sampling completed without hooks');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
