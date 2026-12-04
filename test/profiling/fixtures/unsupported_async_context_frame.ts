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
import {
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
  trace,
} from '@opentelemetry/api';
import {
  SimpleSpanProcessor,
  InMemorySpanExporter,
} from '@opentelemetry/sdk-trace';
import { start, stop } from '../../../src';
import { getEffectiveState } from '../../../src/opamp/effective-state';
import { isProfilingContextManagerSet } from '../../../src/profiling';

async function main() {
  const diagnostics: string[] = [];
  diag.setLogger(
    {
      ...new DiagConsoleLogger(),
      error: (...args) => diagnostics.push(args.join(' ')),
    },
    DiagLogLevel.ERROR
  );
  const exporter = new InMemorySpanExporter();
  const processor = new SimpleSpanProcessor({ exporter });
  process.env.SPLUNK_SNAPSHOT_PROFILER_ENABLED = 'true';
  start({
    serviceName: 'test-app',
    profiling: true,
    metrics: false,
    tracing: { instrumentations: [], spanProcessorFactory: () => processor },
  });
  try {
    assert.ok(
      diagnostics.some((message) => message.includes('AsyncContextFrame')),
      diagnostics.join('\n')
    );
    assert.equal(isProfilingContextManagerSet(), false);
    assert.equal(getEffectiveState().profilerEnabled, false);
    assert.equal(getEffectiveState().snapshotProfilerEnabled, false);
    await trace.getTracer('app').startActiveSpan('request', async (span) => {
      await Promise.resolve();
      assert.equal(trace.getActiveSpan(), span);
      span.end();
    });
    await processor.forceFlush();
    assert.deepEqual(
      exporter.getFinishedSpans().map((span) => span.name),
      ['request']
    );
    console.log('request span exported');
  } finally {
    await stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
