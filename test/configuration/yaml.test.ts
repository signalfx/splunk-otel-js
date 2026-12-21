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
import { describe, test } from 'node:test';
import { strict as assert } from 'assert';

import { loadConfigurationFile } from '../../src/configuration/file';
import { diag } from '@opentelemetry/api';
import { join } from 'path';
import { exampleConfigPath, parseConfigYaml } from './utils';

describe('YAML config file', () => {
  test('missing file', () => {
    assert.throws(
      () => loadConfigurationFile(join(__dirname, 'missing-no.yml')),
      { code: 'ENOENT' }
    );
  });

  test('requires a supported format and validates the whole document', (t) => {
    for (const source of [
      '',
      'file_format: 1.2',
      'file_format: "2.0"',
      'file_format: "one"',
      'file_format: "1"',
      'file_format: "1.2.3"',
    ]) {
      assert.throws(() => parseConfigYaml(source), /file_format/);
    }
    for (const source of [
      'meter_provider: {}',
      'distribution: {splunk: false}',
      'tracer_provider: {processors: []}',
      'tracer_provider: {processors: [{batch: {exporter: {otlp_http: {timeout: -1}}}}]}',
    ]) {
      assert.throws(
        () => parseConfigYaml('file_format: "1.2"\n' + source),
        /Invalid OpenTelemetry config file/
      );
    }
    assert.throws(
      () =>
        parseConfigYaml('file_format: "1.2"\ndisabled: false\ndisabled: true'),
      /unique/
    );
    assert.deepEqual(parseConfigYaml('file_format: "1.0"'), {});
    const warn = t.mock.method(diag, 'warn');
    assert.deepEqual(parseConfigYaml('file_format: "1.3"'), {});
    assert.match(warn.mock.calls[0].arguments[0], /newer/);
  });

  test('validates Splunk settings after environment substitution', () => {
    delete process.env.OTEL_TEST_UNSET;
    const source = (settings: string) =>
      'file_format: "1.2"\ndistribution:\n  splunk: ' + settings;
    for (const [settings, expected] of [
      [
        '{debug_metric_enabled: true}',
        'Unknown configuration setting distribution.splunk.debug_metric_enabled',
      ],
      [
        '{debug_metrics_enabled: "false"}',
        'distribution.splunk.debug_metrics_enabled must be a boolean',
      ],
      [
        '{runtime_metrics: false}',
        'distribution.splunk.runtime_metrics must be a mapping',
      ],
      [
        '{runtime_metrics: {collection_interval: "30000"}}',
        'distribution.splunk.runtime_metrics.collection_interval must be a number',
      ],
      [
        '{package_name_filter: example}',
        'distribution.splunk.package_name_filter must be an array of strings',
      ],
      [
        '{package_name_filter: [example, 42]}',
        'distribution.splunk.package_name_filter[1] must be a string',
      ],
      [
        '{profiling: {always_on: {cpu_profler: null}}}',
        'Unknown configuration setting distribution.splunk.profiling.always_on.cpu_profler',
      ],
      [
        '{profiling: {always_on: {memory_profiler: []}}}',
        'distribution.splunk.profiling.always_on.memory_profiler must be a mapping',
      ],
      [
        '{profiling: {exporter: {otlp_log_http: {endpoint: 123}}}}',
        'distribution.splunk.profiling.exporter.otlp_log_http.endpoint must be a string',
      ],
      [
        '{opamp: {features: {remote_config: "yes"}}}',
        'distribution.splunk.opamp.features.remote_config must be a boolean',
      ],
      [
        '{instrumentations: {htttp: {}}}',
        'Unknown configuration setting distribution.splunk.instrumentations.htttp',
      ],
      [
        '{instrumentations: {http: {capture_uri_parameters: [user, 3]}}}',
        'distribution.splunk.instrumentations.http.capture_uri_parameters[1] must be a string',
      ],
      [
        '{instrumentations: {express: {disabled: "no"}}}',
        'distribution.splunk.instrumentations.express.disabled must be a boolean',
      ],
      [
        '{instrumentations: {express: {capture_uri_parameters: []}}}',
        'Unknown configuration setting distribution.splunk.instrumentations.express.capture_uri_parameters',
      ],
    ]) {
      assert.throws(() => parseConfigYaml(source(settings)), {
        message: expected,
      });
    }

    assert.throws(
      () =>
        parseConfigYaml(
          source('{debug_metrics_enabled: "${OTEL_TEST_UNSET:-false}"}')
        ),
      /distribution\.splunk\.debug_metrics_enabled must be a boolean/
    );
    assert.equal(
      parseConfigYaml(
        'file_format: "1.2"\ndistribution:\n  splunk:\n    debug_metrics_enabled: ${OTEL_TEST_UNSET:-false}'
      ).distribution?.splunk?.debug_metrics_enabled,
      false
    );
  });

  test('preserves other distributions and bare Splunk features', () => {
    const config = parseConfigYaml(`file_format: "1.2"
distribution:
  example: {profiling: false, custom: [1, 2]}
  splunk:
    runtime_metrics:
    opamp:
    profiling:
      always_on:
        cpu_profiler:
        memory_profiler:
      callgraphs:
`);
    assert.deepEqual(config.distribution, {
      example: { profiling: false, custom: [1, 2] },
      splunk: {
        runtime_metrics: null,
        opamp: null,
        profiling: {
          always_on: { cpu_profiler: null, memory_profiler: null },
          callgraphs: null,
        },
      },
    });
  });

  test('loads the example configuration', () => {
    const config = loadConfigurationFile(exampleConfigPath());
    assert.ok(config);

    assert.deepStrictEqual(config.log_level, 'warn');
    assert.deepStrictEqual(config.attribute_limits, {
      attribute_value_length_limit: 4090,
      attribute_count_limit: 110,
    });
    assert.deepStrictEqual(config.propagator, {
      composite: [
        { tracecontext: null },
        { baggage: null },
        { b3: null },
        { b3multi: null },
      ],
      composite_list: 'tracecontext,baggage,b3,b3multi,xray',
    });
    assert.deepStrictEqual(config.distribution?.splunk, {
      use_bundled_instrumentations: true,
      package_name_filter: ['MyApiGw'],
      runtime_metrics: {
        collection_interval: 30000,
      },
      instrumentations: {
        http: {
          trace_response_header_enabled: false,
          capture_uri_parameters: ['userId'],
        },
        redis: {
          include_command_args: true,
        },
      },
      profiling: {
        exporter: {
          otlp_log_http: {
            endpoint: 'http://collector:4318/v1/logs',
          },
        },
        always_on: {
          cpu_profiler: {
            sampling_interval: 5,
          },
          memory_profiler: null,
        },
        callgraphs: {
          sampling_interval: 2,
          selection_probability: 0.01,
        },
      },
    });
  });
});
