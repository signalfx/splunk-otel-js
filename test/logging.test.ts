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
import {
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

describe('logging', () => {
  describe('startLogging', () => {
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
