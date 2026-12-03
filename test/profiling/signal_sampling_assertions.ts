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
import { setTimeout as delay } from 'node:timers/promises';
import type { SpanContext } from '@opentelemetry/api';
import type {
  ProfilingStacktrace,
  SignalSamplingExtension,
} from '../../src/profiling/types';

export async function waitForDroppedSamples(
  extension: SignalSamplingExtension,
  handles: Record<string, number>,
  timeoutMs = 3_000
) {
  const profilers = Object.entries(handles);
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const drops = profilers.map(([name, handle]) => ({
      name,
      count: extension.getDroppedSamples(handle),
    }));
    if (drops.every(({ count }) => (count ?? 0) > 0)) return;
    if (performance.now() >= deadline) {
      const counts = drops
        .map(({ name, count }) => `${name}: ${count}`)
        .join(', ');
      assert.fail(
        `Timed out after ${timeoutMs} ms waiting for SIGPROF context buffer overflow (dropped samples by profiler: ${counts})`
      );
    }
    await delay(10);
  }
}

export function hasContextLabel(sample: ProfilingStacktrace) {
  return sample.traceId !== undefined || sample.spanId !== undefined;
}

export function assertIds(sample: ProfilingStacktrace, expected?: SpanContext) {
  const traceId = sample.traceId?.toString('hex');
  const spanId = sample.spanId?.toString('hex');
  const failure =
    traceId !== expected?.traceId || spanId !== expected?.spanId
      ? JSON.stringify(sample)
      : undefined;
  assert.equal(traceId, expected?.traceId, failure);
  assert.equal(spanId, expected?.spanId, failure);
  assert.match(sample.timestamp, /^\d{19,}$/);
}

export function assertFunctionSamples(
  samples: ProfilingStacktrace[],
  name: string,
  expected?: SpanContext
) {
  // Traced work must have attributed samples. Check every reported ID pair,
  // including partial pairs. For root work, check every stack is unlabelled.
  const matching = samples.filter(
    (sample) =>
      sample.stacktrace.some((frame) => frame[1] === name) &&
      (!expected || hasContextLabel(sample))
  );
  assert.ok(
    matching.length > 0,
    `No ${expected ? 'attributed ' : ''}samples in ${name}`
  );
  for (const sample of matching) assertIds(sample, expected);
}
