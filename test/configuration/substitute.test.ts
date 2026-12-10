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
import { test } from 'node:test';
import { strict as assert } from 'assert';

import { parseConfigYaml } from './utils';

// Escaped dollars and substituted values must never start another expansion.
test('file configuration expands environment references once', () => {
  const cases = [
    ['', ''],
    ['bla bla bla 123', 'bla bla bla 123'],
    ['${OTEL_TEST_STRING}', 'value'],
    ['${env:OTEL_TEST_STRING}', 'value'],
    ['${OTEL_TEST_MISSING}', ''],
    ['${OTEL_TEST_MISSING:-fallback}', 'fallback'],
    ['$${OTEL_TEST_STRING:-fallback}', '${OTEL_TEST_STRING:-fallback}'],
    ['$${OTEL_TEST_STRING:-${OTEL_TEST_STRING}}', '${OTEL_TEST_STRING:-value}'],
    [
      '${OTEL_TEST_MISSING:-$${OTEL_TEST_MISSING}}',
      '${OTEL_TEST_MISSING:-${OTEL_TEST_MISSING}}',
    ],
    ['${OTEL_TEST_MISSING:-${OTEL_TEST_STRING}}', '${OTEL_TEST_STRING}'],
    ['${OTEL_TEST_ESCAPED}', 'value$$'],
    ['$${OTEL_TEST_STRING}', '${OTEL_TEST_STRING}'],
    ['$$${OTEL_TEST_STRING}', '$value'],
    ['$$$${OTEL_TEST_STRING}', '$${OTEL_TEST_STRING}'],
    ['foo ${OTEL_TEST_STRING} ${OTEL_TEST_FLOAT}', 'foo value 1.1'],
    ['a $$ b', 'a $ b'],
    ['a $ b', 'a $ b'],
  ];
  process.env.OTEL_TEST_STRING = 'value';
  process.env.OTEL_TEST_FLOAT = '1.1';
  process.env.OTEL_TEST_ESCAPED = 'value$$';
  delete process.env.OTEL_TEST_MISSING;
  const config = parseConfigYaml(
    'file_format: "1.2"\ndistribution:\n  example:\n    values: ' +
      JSON.stringify(cases.map(([template]) => template))
  );
  assert.deepEqual(config.distribution?.example, {
    values: cases.map(([, expected]) => expected),
  });
});
