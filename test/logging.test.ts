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

import { logs } from '@opentelemetry/api';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as ProtobufLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import {
  BatchLogRecordProcessor,
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  ConsoleLogRecordExporter,
} from '@opentelemetry/sdk-logs';
import { strict as assert } from 'assert';
import { describe, it } from 'node:test';
import { start, stop } from '../src';
import { _setDefaultOptions } from '../src/logging';
import { cleanEnvironment, TestLogStream } from './utils';
import {
  resetConfiguration,
  setGlobalConfiguration,
} from '../src/configuration';

describe('logging', () => {
  describe('startLogging', () => {
    it('defaults OTLP logs to protobuf, honors protocol overrides and rejects gRPC', (t) => {
      cleanEnvironment();
      t.after(cleanEnvironment);
      const options = _setDefaultOptions();
      const exporter = () => {
        const [processor] = options.logRecordProcessorFactory(
          options
        ) as BatchLogRecordProcessor[];
        t.after(() => processor.shutdown());
        return processor['_exporter'];
      };

      assert.ok(exporter() instanceof ProtobufLogExporter);
      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json';
      assert.ok(exporter() instanceof JsonLogExporter);

      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'grpc';
      assert.throws(exporter, /Unsupported OTLP logs protocol "grpc"/);
      process.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL = 'http/protobuf';
      assert.ok(exporter() instanceof ProtobufLogExporter);

      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/protobuf';
      process.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL = 'http/json';
      assert.ok(exporter() instanceof JsonLogExporter);
      process.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL = 'grpc';
      assert.throws(exporter, /Unsupported OTLP logs protocol "grpc"/);
    });

    it('reads log batching settings from the environment only in environment mode', async (t) => {
      cleanEnvironment();
      process.env.OTEL_LOGS_EXPORTER = 'console';
      process.env.OTEL_BLRP_MAX_QUEUE_SIZE = '80';
      process.env.OTEL_BLRP_MAX_EXPORT_BATCH_SIZE = '0';
      process.env.OTEL_BLRP_SCHEDULE_DELAY = '250';
      process.env.OTEL_BLRP_EXPORT_TIMEOUT = '500';
      const options = _setDefaultOptions();
      const [batch] = options.logRecordProcessorFactory(
        options
      ) as BatchLogRecordProcessor[];
      t.after(() => batch.shutdown());
      assert.equal(batch['_maxQueueSize'], 80);
      // The SDK clamps its default batch size to the queue size.
      assert.equal(batch['_maxExportBatchSize'], 80);
      assert.equal(batch['_scheduledDelayMillis'], 250);
      assert.equal(batch['_exportTimeoutMillis'], 500);

      t.after(resetConfiguration);
      setGlobalConfiguration({ file_format: '1.2' });
      assert.deepEqual(options.logRecordProcessorFactory(options), []);
    });

    it('exports stable API and instrumented Bunyan logs', async (t) => {
      cleanEnvironment();
      process.env.SPLUNK_AUTOMATIC_LOG_COLLECTION = 'true';
      const exporter = new InMemoryLogRecordExporter();
      const logger = logs.getLogger('test');

      t.after(stop);
      start({
        serviceName: 'test',
        logging: {
          logRecordProcessorFactory: () =>
            new SimpleLogRecordProcessor({ exporter }),
        },
      });
      const provider = logs.getLoggerProvider();
      assert(provider instanceof LoggerProvider);

      logger.emit({ body: 'stable API log' });
      const bunyanLogger = require('bunyan').createLogger({
        name: 'test',
        stream: new TestLogStream().stream,
      });
      bunyanLogger.info('Bunyan log');
      await provider.forceFlush();

      assert.deepStrictEqual(
        exporter.getFinishedLogRecords().map((record) => record.body),
        ['stable API log', 'Bunyan log']
      );
    });

    it('allows overriding log processors', () => {
      const options = _setDefaultOptions({
        logRecordProcessorFactory: () => {
          return new SimpleLogRecordProcessor({
            exporter: new ConsoleLogRecordExporter(),
          });
        },
        serviceName: '',
      });
      const exporter = options.logRecordProcessorFactory(options);
      assert(exporter instanceof SimpleLogRecordProcessor);
    });
  });
});
