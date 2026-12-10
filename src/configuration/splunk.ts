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

// Every setting is optional. YAML null selects the default for a scalar or
// enables a feature with its defaults when the presence of its block is meaningful.
type Fields = { [key: string]: Field };
type Field = keyof ScalarValues | Fields | (() => Fields);
type ScalarValues = {
  boolean: boolean;
  number: number;
  string: string;
  'string[]': string[];
};

const commonInstrumentation = { disabled: 'boolean' } as const;

function instrumentationFields() {
  // Loading the registry here keeps parsing files without instrumentation
  // settings independent of the bundled instrumentations.
  const {
    bundledInstrumentations,
  }: typeof import('../instrumentations') = require('../instrumentations');
  const bundled: Record<string, typeof commonInstrumentation> =
    Object.fromEntries(
      bundledInstrumentations.map(({ shortName }) => [
        shortName,
        commonInstrumentation,
      ])
    );
  return Object.assign(bundled, {
    http: {
      ...commonInstrumentation,
      trace_response_header_enabled: 'boolean',
      capture_uri_parameters: 'string[]',
    },
    redis: { ...commonInstrumentation, include_command_args: 'boolean' },
    graphql: { ...commonInstrumentation, resolve_spans_enabled: 'boolean' },
  } as const satisfies Record<string, Fields>);
}

const splunkFields = {
  use_bundled_instrumentations: 'boolean',
  package_name_filter: 'string[]',
  debug_metrics_enabled: 'boolean',
  runtime_metrics: { collection_interval: 'number' },
  instrumentations: instrumentationFields,
  profiling: {
    exporter: { otlp_log_http: { endpoint: 'string' } },
    always_on: {
      cpu_profiler: {
        sampling_interval: 'number',
        collection_interval: 'number',
      },
      memory_profiler: { max_stack_depth: 'number' },
    },
    callgraphs: {
      sampling_interval: 'number',
      selection_probability: 'number',
    },
  },
  opamp: { endpoint: 'string', features: { remote_config: 'boolean' } },
} as const satisfies Fields;

type Settings<T> = { [K in keyof T]?: Setting<T[K]> | null };
type Setting<T> = T extends keyof ScalarValues
  ? ScalarValues[T]
  : T extends () => infer F
    ? Settings<F>
    : Settings<T>;

export type SplunkConfiguration = Settings<typeof splunkFields>;

function validateMapping(value: unknown, path: string, fields: Fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${path} must be a mapping`);

  for (const [key, entry] of Object.entries(value)) {
    const fieldPath = `${path}.${key}`;
    if (!Object.prototype.hasOwnProperty.call(fields, key))
      throw new Error(`Unknown configuration setting ${fieldPath}`);

    if (entry === null) continue;
    const rule = fields[key];
    const field = typeof rule === 'function' ? rule() : rule;
    if (typeof field === 'object') {
      validateMapping(entry, fieldPath, field);
    } else if (field === 'string[]') {
      if (!Array.isArray(entry))
        throw new Error(`${fieldPath} must be an array of strings`);
      for (const [index, item] of entry.entries()) {
        if (typeof item !== 'string')
          throw new Error(`${fieldPath}[${index}] must be a string`);
      }
    } else if (
      typeof entry !== field ||
      (field === 'number' && !Number.isFinite(entry))
    ) {
      throw new Error(`${fieldPath} must be a ${field}`);
    }
  }
}

export function validateSplunkConfig(
  value: unknown
): asserts value is SplunkConfiguration {
  validateMapping(value, 'distribution.splunk', splunkFields);
}
