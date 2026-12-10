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
import { afterEach, beforeEach, test } from 'node:test';
import { logs } from '@opentelemetry/api';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import { start, stop } from '../../src';
import { resetConfiguration } from '../../src/configuration';
import { cleanEnvironment } from '../utils';
import { withConfigFile } from './utils';

beforeEach(cleanEnvironment);
afterEach(async () => {
  await stop();
  resetConfiguration();
});

for (const [name, provider, error] of [
  [
    'gRPC trace exporter',
    'tracer_provider: {processors: [{batch: {exporter: {otlp_grpc: null}}}]}',
    /Unsupported configured span exporter: otlp_grpc/,
  ],
  [
    'gRPC metric exporter',
    'meter_provider: {readers: [{periodic: {exporter: {otlp_grpc: {}}}}]}',
    /Unsupported configured metric exporter: otlp_grpc/,
  ],
  [
    'gRPC log exporter',
    'logger_provider: {processors: [{simple: {exporter: {otlp_grpc: {}}}}]}',
    /Unsupported configured log exporter: otlp_grpc/,
  ],
  [
    'unknown log exporter',
    'logger_provider: {processors: [{simple: {exporter: {missing_exporter: null}}}]}',
    /missing_exporter/,
  ],
] as const) {
  test(`rejects a configured ${name}`, () => {
    withConfigFile(
      'file_format: "1.2"\nlog_level: error\n' + provider,
      (path) => {
        process.env.OTEL_CONFIG_FILE = path;
        assert.throws(() => start(), error);
      }
    );
  });
}

test('shuts down the logger provider when tracing fails to start', (t) => {
  const shutdown = t.mock.method(LoggerProvider.prototype, 'shutdown');
  process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = 'grpc';
  assert.throws(
    () => start({ logging: true, tracing: { instrumentations: [] } }),
    /Unsupported OTLP traces protocol "grpc"/
  );
  assert.equal(shutdown.mock.callCount(), 1);
  assert.ok(!(logs.getLoggerProvider() instanceof LoggerProvider));
});
