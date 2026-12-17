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
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metrics, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { DnsInstrumentation } from '@opentelemetry/instrumentation-dns';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { start, stop } from '../../src';
import { cleanEnvironment } from '../utils';
import { SnapshotSpanProcessor } from '../../src/tracing/snapshots/SnapshotSpanProcessor';
import * as snapshots from '../../src/tracing/snapshots/Snapshots';

test('explicit processors run alongside snapshots and stop flushes the provider that owns them', async (t) => {
  cleanEnvironment();
  const external = new TracerProvider();
  trace.setGlobalTracerProvider(external);
  const externalPropagator = new W3CTraceContextPropagator();
  assert.ok(propagation.setGlobalPropagator(externalPropagator));
  const externalMeters = new MeterProvider();
  metrics.setGlobalMeterProvider(externalMeters);
  const globalProvider = trace.getTracerProvider();
  const externalShutdown = t.mock.method(external, 'shutdown');
  t.after(async () => {
    trace.disable();
    propagation.disable();
    metrics.disable();
    await external.shutdown();
    await externalMeters.shutdown();
  });

  const snapshotBegin = t.mock.fn(() => true);
  const snapshot = new SnapshotSpanProcessor({
    traceSnapshotBegin: snapshotBegin,
    traceSnapshotEnd: () => {},
  });
  t.mock.method(snapshots, 'snapshotSpanProcessor', () => snapshot);
  const instrumentation = new DnsInstrumentation();
  const setProvider = t.mock.method(instrumentation, 'setTracerProvider');
  const setMeterProvider = t.mock.method(instrumentation, 'setMeterProvider');
  const exporter = new InMemorySpanExporter();
  const send = t.mock.method(exporter, 'export');
  const processors = [new BatchSpanProcessor({ exporter })];
  start({
    metrics: { metricReaderFactory: () => [], runtimeMetricsEnabled: false },
    tracing: {
      tracerConfig: { spanProcessors: processors },
      spanProcessorFactory: () =>
        assert.fail('an explicit processor list takes precedence'),
      instrumentations: [instrumentation],
    },
  });
  t.after(stop);

  const [provider] = setProvider.mock.calls[0].arguments;
  assert.equal(setMeterProvider.mock.callCount(), 1);
  assert.notEqual(setMeterProvider.mock.calls[0].arguments[0], externalMeters);
  const baggage = propagation.createBaggage({
    'splunk.trace.snapshot.volume': { value: 'highest' },
  });
  const parent = propagation.setBaggage(ROOT_CONTEXT, baggage);
  provider.getTracer('test').startSpan('snapshot', {}, parent).end();
  assert.equal(snapshotBegin.mock.callCount(), 1);
  assert.equal(processors.length, 1);

  await stop();
  assert.equal(send.mock.calls[0].arguments[0][0].name, 'snapshot');
  assert.equal(externalShutdown.mock.callCount(), 0);
  assert.equal(trace.getTracerProvider(), globalProvider);
  assert.deepEqual(propagation.fields(), externalPropagator.fields());
  assert.equal(metrics.getMeterProvider(), externalMeters);
});
