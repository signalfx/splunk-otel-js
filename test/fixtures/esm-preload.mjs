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
import { lookup } from 'node:dns';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { logs, trace } from '@opentelemetry/api';

const require = createRequire(import.meta.url);
const {
  InstrumentationBase,
  InstrumentationNodeModuleDefinition,
} = require('@opentelemetry/instrumentation');

// pg has a native ESM entry point that imports a CommonJS implementation.
class PgExportInstrumentation extends InstrumentationBase {
  init() {
    return new InstrumentationNodeModuleDefinition('pg', ['*'], (pg) => {
      this._wrap(
        pg,
        'escapeIdentifier',
        (original) => (name) => original(name.toUpperCase())
      );
      return pg;
    });
  }
}
new PgExportInstrumentation('test.pg-esm', '1.0.0');
const { escapeIdentifier } = await import('pg');
assert.equal(escapeIdentifier('mixedCase'), '"MIXEDCASE"');

await trace.getTracer('test').startActiveSpan('esm-parent', async (span) => {
  await promisify(lookup)('127.0.0.1');
  logs.getLogger('test').emit({ body: 'esm-log' });
  span.end();
});
await require('../../src/start').stop();
