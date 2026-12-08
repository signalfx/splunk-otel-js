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
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { toBatchSpanProcessorOptions } from '../../src/tracing/sdkTraceCompatibility';

test('legacy batch settings retain environment fallbacks and explicit overrides', () => {
  const previousQueueSize = process.env.OTEL_BSP_MAX_QUEUE_SIZE;
  process.env.OTEL_BSP_MAX_QUEUE_SIZE = '42';

  try {
    const exporter = new InMemorySpanExporter();
    assert.equal(toBatchSpanProcessorOptions(exporter).maxQueueSize, 42);
    assert.equal(
      toBatchSpanProcessorOptions(exporter, { maxQueueSize: 7 }).maxQueueSize,
      7
    );
  } finally {
    if (previousQueueSize === undefined) {
      delete process.env.OTEL_BSP_MAX_QUEUE_SIZE;
    } else {
      process.env.OTEL_BSP_MAX_QUEUE_SIZE = previousQueueSize;
    }
  }
});
