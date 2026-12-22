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
import { beforeEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';

import { loadConfigurationFile } from '../../src/configuration/file';
import { join } from 'path';
import { cleanEnvironment } from '../utils';
import { parseConfigYaml } from './utils';

describe('YAML environment variable substitution', () => {
  beforeEach(() => {
    cleanEnvironment();
  });

  test('substitutes scalar values once, preserves quoted strings and leaves keys intact', () => {
    process.env.TEST_YAML_EMPTY = '';
    process.env.TEST_YAML_MAP = '{unwanted: true}';
    process.env.TEST_YAML_NESTED = '${TEST_YAML_EMPTY}';
    const result = parseConfigYaml(
      [
        'file_format: "1.2"',
        'distribution:',
        '  example:',
        '    ${TEST_YAML_EMPTY}:',
        '      - ${TEST_YAML_EMPTY:--42}',
        '      - "1.2.3"',
        "      - '${TEST_YAML_EMPTY:-true}'",
        '      - ${TEST_YAML_EMPTY:-123ms}',
        '      - ${TEST_YAML_MAP}',
        '      - ${TEST_YAML_NESTED}',
        '      - ${TEST_YAML_EMPTY}',
        '      - ${env:TEST_YAML_EMPTY:-true}',
        '      - 1.2.3',
      ].join('\n')
    );
    assert.deepEqual(result.distribution?.example, {
      '${TEST_YAML_EMPTY}': [
        -42,
        '1.2.3',
        'true',
        '123ms',
        '{unwanted: true}',
        '${TEST_YAML_EMPTY}',
        null,
        true,
        '1.2.3',
      ],
    });
    assert.throws(
      () => parseConfigYaml('file_format: "1.2"\ndisabled: ${1INVALID}'),
      /invalid env var substitution/i
    );
  });

  test('loads the example configuration', () => {
    process.env.SPLUNK_ACCESS_TOKEN = 'hehe123';
    process.env.SPLUNK_REALM = 'eu0';
    process.env.SPLUNK_TRACE_RESPONSE_HEADER_ENABLED = 'true';
    process.env.SPLUNK_SNAPSHOT_SAMPLING_INTERVAL = '15';
    process.env.SPLUNK_SNAPSHOT_SELECTION_PROBABILITY = '0.02';
    process.env.OTEL_SERVICE_NAME = 'foobar42';

    const config = loadConfigurationFile(
      join(__dirname, 'example-env-config.yaml')
    );
    assert.ok(config);

    assert.deepStrictEqual(
      config.tracer_provider?.processors[0].batch?.exporter.otlp_http?.endpoint,
      'https://ingest.eu0.observability.splunkcloud.com/v2/trace/otlp'
    );
    assert.deepStrictEqual(
      config.tracer_provider?.processors[0].batch?.exporter.otlp_http?.headers,
      [{ name: 'X-SF-TOKEN', value: 'hehe123' }]
    );

    assert.deepStrictEqual(
      config.distribution?.splunk?.instrumentations?.['http']
        ?.trace_response_header_enabled,
      true
    );

    assert.deepStrictEqual(
      config.distribution?.splunk?.profiling?.callgraphs?.sampling_interval,
      15
    );

    assert.deepStrictEqual(
      config.distribution?.splunk?.profiling?.callgraphs?.selection_probability,
      0.02
    );

    assert.deepStrictEqual(
      config.distribution?.splunk?.use_bundled_instrumentations,
      false
    );

    assert.deepStrictEqual(config.resource?.attributes?.[0].value, 'foobar42');
  });
});
