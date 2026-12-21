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

import { RedisInstrumentation } from '@opentelemetry/instrumentation-redis';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { parseOptionsAndConfigureInstrumentations } from '../../../src/instrumentations';
import { startTracing, stopTracing } from '../../../src/tracing';

export async function assertRedisStatement(
  t: TestContext,
  includeCommandArgs: boolean,
  expected: string
) {
  process.env.SPLUNK_REDIS_INCLUDE_COMMAND_ARGS = String(includeCommandArgs);
  const server = createServer((socket) => {
    let data = '';
    socket.on('data', (d) => {
      data += d;

      if (data.endsWith('bar\r\n')) {
        socket.write('$2\r\nok\r\n');
        data = '';
      }
    });
  });
  const listening = once(server, 'listening');
  const host = '127.0.0.1';
  server.listen(0, host);
  await listening;
  const { port } = server.address() as AddressInfo;

  let disconnectClient: (() => void) | undefined;
  t.after(async () => {
    disconnectClient?.();
    await Promise.all([promisify(server.close).call(server), stopTracing()]);
  });

  const exporter = new InMemorySpanExporter();
  const spanProcessor = new SimpleSpanProcessor({ exporter });
  const { tracingOptions } = parseOptionsAndConfigureInstrumentations({
    tracing: {
      serviceName: 'test-service',
      instrumentations: [new RedisInstrumentation()],
      spanExporterFactory: () => exporter,
      spanProcessorFactory: () => [spanProcessor],
    },
  });
  startTracing(tracingOptions);

  const client = require('redis').createClient({
    no_ready_check: true,
    host,
    port,
  });
  disconnectClient = () => client.end(true);

  await promisify(client.hget).call(client, 'foo', 'bar');
  await spanProcessor.forceFlush();
  const [span] = exporter.getFinishedSpans();
  assert.ok(span, 'Expected a Redis span');
  assert.equal(span.attributes['db.query.text'], expected);
}
