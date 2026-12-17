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
import { V8InterruptProfilingContextManager } from '../../../src/profiling/V8InterruptProfilingContextManager';
import type { ContextSamplingExtension } from '../../../src/profiling/types';
import { spinForSampling } from '../integer_workload';

const extension: ContextSamplingExtension =
  require('../../../src/native_ext').contextSampling;
const manager = new V8InterruptProfilingContextManager().enable();
const spanContext = {
  traceId: '11111111111111111111111111111111',
  spanId: 'aaaaaaaaaaaaaaaa',
  traceFlags: 1,
};

const handle = extension.start({
  name: 'context-sampling-natural-exit',
  samplingIntervalMicroseconds: 1000,
});

manager
  .with(trace.setSpanContext(ROOT_CONTEXT, spanContext), async () => {
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    (function hookFreeBusyWork() {
      spinForSampling(process.platform === 'win32' ? 200 : 100);
    })();

    const profile = extension.collect(handle);
    assert.ok(profile);
    const samples = profile.stacktraces.filter(({ stacktrace }) =>
      stacktrace.some((frame) => frame[1] === 'hookFreeBusyWork')
    );
    assert.ok(samples.length > 0, 'Expected samples from hook-free busy work');
    for (const sample of samples) {
      assert.equal(sample.traceId?.toString('hex'), spanContext.traceId);
      assert.equal(sample.spanId?.toString('hex'), spanContext.spanId);
    }
    // Deliberately leave the requester running. Its thread and cleanup hook must
    // allow normal process exit, without process.exit() or a profiler stop call.
    console.log('context sampling completed without hooks');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
