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

import { strict as assert } from 'assert';
import { test } from 'node:test';
import { trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { start, stop } from '../../src';
import { cleanEnvironment } from '../utils';

test('start() applies the general attribute count limit to exported spans', async (t) => {
  cleanEnvironment();
  process.env.OTEL_ATTRIBUTE_COUNT_LIMIT = '7';

  const exporter = new InMemorySpanExporter();
  const processor = new SimpleSpanProcessor({ exporter });
  t.after(stop);
  start({
    serviceName: 'span-limit-test',
    metrics: false,
    tracing: {
      instrumentations: [],
      spanProcessorFactory: () => processor,
    },
  });

  const span = trace.getTracer('span-limit-test').startSpan('limited span');
  for (let i = 1; i <= 8; i++) {
    span.setAttribute(`attribute${i}`, i);
  }
  span.end();
  await processor.forceFlush();

  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 1);
  assert.equal(Object.keys(spans[0].attributes).length, 7);
  assert.equal(spans[0].droppedAttributesCount, 1);
});
