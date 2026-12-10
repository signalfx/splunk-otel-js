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

import { getEnvBoolean, getEnvNumber, getNonEmptyEnvVar } from './utils';
import { EnvVarKey } from './types';
import { makeSampler } from './configuration/sampler';
import type { Sampler } from '@opentelemetry/sdk-trace';
import { stringify as stringifyYaml } from 'yaml';
import {
  emptyResource,
  Resource,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import { diag } from '@opentelemetry/api';
import { config as configApi } from '@opentelemetry/api-config';
import {
  type BatchSpanProcessorConfigModel as ConfigBatchSpanProcessor,
  createConfigProvider,
  mergePropagatorCompositeConfig,
  mergeResourceAttributesConfig,
} from '@opentelemetry/sdk-config';
import { getNumberFromEnv } from '@opentelemetry/core';
import {
  configuredOtlpEndpoint,
  type SignalName,
} from './configuration/convert';
import { getEffectiveState } from './opamp/effective-state';
import { DEFAULT_SNAPSHOT_SELECTION_PROBABILITY } from './tracing/snapshots';
import { fileLogLevel, type DistroConfiguration } from './configuration/file';
import type { SplunkConfiguration } from './configuration/splunk';

export type { DistroConfiguration, SplunkConfiguration };
export type SplunkRuntimeMetricsConf = { collectionInterval?: number };

let globalConfiguration: DistroConfiguration | undefined;

export function registerInstrumentationConfig() {
  const config = globalConfiguration;
  if (!config) return;
  if (
    [
      config.attribute_limits,
      config.tracer_provider?.limits,
      config.logger_provider?.limits,
    ].some((limits) => limits?.attribute_value_depth_limit != null)
  ) {
    diag.warn('The Node SDK does not support attribute_value_depth_limit');
  }
  if (
    config.meter_provider?.['view_matching_mode/development'] === 'composable'
  ) {
    diag.warn('The Node SDK supports independent metric views only');
  }
  if (
    config.tracer_provider?.['tracer_configurator/development'] ||
    config.meter_provider?.['meter_configurator/development']
  ) {
    diag.warn(
      'The Node SDK does not support tracer_configurator/development or meter_configurator/development'
    );
  }
  if (
    config.meter_provider?.exemplar_filter &&
    config.meter_provider.exemplar_filter !== 'always_off'
  ) {
    diag.warn('The Node SDK does not collect metric exemplars');
  }
  const provider = createConfigProvider(config);
  if (!configApi.setGlobalConfigProvider(provider)) return;
  return () => {
    if (configApi.getConfigProvider() === provider) configApi.disable();
  };
}

export function setGlobalConfiguration(config: DistroConfiguration) {
  globalConfiguration = config;
}

// Tests run applications with different configurations in the same process.
export function resetConfiguration() {
  globalConfiguration = undefined;
}

export function hasDeclarativeConfig(): boolean {
  return globalConfiguration !== undefined;
}

type BatchProcessorSettings = Omit<ConfigBatchSpanProcessor, 'exporter'>;

function configuredInteger(name: string, value: unknown, minimum: number) {
  if (value == null) return undefined;
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum
  ) {
    return value;
  }
  diag.warn(`Ignoring ${name}=${value} (expected an integer >= ${minimum}).`);
  return undefined;
}

export function getConfigLimit(
  keys: EnvVarKey | EnvVarKey[],
  defaultValue: number
): number {
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    const value =
      globalConfiguration === undefined
        ? getNumberFromEnv(key)
        : fetchConfigValue(key, globalConfiguration);
    const limit = configuredInteger(key, value, 0);
    if (limit !== undefined) return limit;
  }
  return defaultValue;
}

export function getBatchProcessorOptions(
  prefix: 'OTEL_BSP' | 'OTEL_BLRP',
  batch?: BatchProcessorSettings
) {
  const fromFile = batch !== undefined || hasDeclarativeConfig();
  function read(
    field: keyof BatchProcessorSettings,
    envSuffix: string,
    minimum: number
  ) {
    const name = fromFile ? field : `${prefix}_${envSuffix}`;
    const value = fromFile ? batch?.[field] : getNumberFromEnv(name);
    return configuredInteger(name, value, minimum);
  }

  return {
    maxQueueSize: read('max_queue_size', 'MAX_QUEUE_SIZE', 1),
    maxExportBatchSize: read(
      'max_export_batch_size',
      'MAX_EXPORT_BATCH_SIZE',
      1
    ),
    scheduledDelayMillis: read('schedule_delay', 'SCHEDULE_DELAY', 0),
    exportTimeoutMillis: read('export_timeout', 'EXPORT_TIMEOUT', 0),
  };
}

function splunkConfig(
  config: DistroConfiguration
): SplunkConfiguration | undefined {
  return config.distribution?.splunk;
}

function fetchConfigValue(key: EnvVarKey, config: DistroConfiguration) {
  switch (key) {
    case 'OTEL_ATTRIBUTE_COUNT_LIMIT': {
      return config.attribute_limits?.attribute_count_limit;
    }
    case 'OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT': {
      return config.attribute_limits?.attribute_value_length_limit;
    }
    case 'OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT': {
      return config.tracer_provider?.limits?.event_attribute_count_limit;
    }
    case 'OTEL_LINK_ATTRIBUTE_COUNT_LIMIT': {
      return config.tracer_provider?.limits?.link_attribute_count_limit;
    }
    case 'OTEL_LOG_LEVEL': {
      return fileLogLevel(config.log_level);
    }
    case 'OTEL_SERVICE_NAME': {
      return configGetResource().attributes['service.name'];
    }
    case 'OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT': {
      return config.tracer_provider?.limits?.attribute_count_limit;
    }
    case 'OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT': {
      return config.tracer_provider?.limits?.attribute_value_length_limit;
    }
    case 'OTEL_SPAN_EVENT_COUNT_LIMIT': {
      return config.tracer_provider?.limits?.event_count_limit;
    }
    case 'OTEL_SPAN_LINK_COUNT_LIMIT': {
      return config.tracer_provider?.limits?.link_count_limit;
    }
    case 'SPLUNK_AUTOMATIC_LOG_COLLECTION': {
      return config.logger_provider !== undefined;
    }
    case 'SPLUNK_DEBUG_METRICS_ENABLED': {
      return splunkConfig(config)?.debug_metrics_enabled;
    }
    case 'SPLUNK_INSTRUMENTATION_METRICS_ENABLED': // TODO: Is this env var actually necessary?
    case 'SPLUNK_METRICS_ENABLED': {
      return config.meter_provider !== undefined;
    }
    case 'OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED': {
      return splunkConfig(config)?.use_bundled_instrumentations;
    }
    case 'SPLUNK_PROFILER_ENABLED': {
      const cpuProfiler =
        splunkConfig(config)?.profiling?.always_on?.cpu_profiler;

      if (cpuProfiler === null || typeof cpuProfiler === 'object') {
        return true;
      }

      return false;
    }
    case 'SPLUNK_PROFILER_LOGS_ENDPOINT': {
      const endpoint =
        splunkConfig(config)?.profiling?.exporter?.otlp_log_http?.endpoint;

      if (typeof endpoint === 'string') {
        return endpoint;
      }

      return undefined;
    }
    case 'SPLUNK_SNAPSHOT_PROFILER_ENABLED': {
      return splunkConfig(config)?.profiling?.callgraphs !== undefined;
    }
    case 'SPLUNK_PROFILER_CALL_STACK_INTERVAL': {
      return splunkConfig(config)?.profiling?.always_on?.cpu_profiler
        ?.sampling_interval;
    }
    case 'SPLUNK_CPU_PROFILER_COLLECTION_INTERVAL': {
      return splunkConfig(config)?.profiling?.always_on?.cpu_profiler
        ?.collection_interval;
    }
    case 'SPLUNK_PROFILER_MEMORY_ENABLED': {
      return (
        splunkConfig(config)?.profiling?.always_on?.memory_profiler !==
        undefined
      );
    }
    case 'SPLUNK_SNAPSHOT_PROFILER_SAMPLING_INTERVAL': {
      return splunkConfig(config)?.profiling?.callgraphs?.sampling_interval;
    }
    case 'SPLUNK_SNAPSHOT_SELECTION_PROBABILITY':
    case 'SPLUNK_SNAPSHOT_SELECTION_RATE': {
      return splunkConfig(config)?.profiling?.callgraphs?.selection_probability;
    }
    case 'SPLUNK_REALM': {
      return undefined;
    }
    case 'SPLUNK_TRACE_RESPONSE_HEADER_ENABLED': {
      return splunkConfig(config)?.instrumentations?.http
        ?.trace_response_header_enabled;
    }
    case 'OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT': {
      return config?.logger_provider?.limits?.attribute_count_limit;
    }
    case 'OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT': {
      return config?.logger_provider?.limits?.attribute_value_length_limit;
    }
    case 'SPLUNK_TRACING_ENABLED': {
      return config.tracer_provider !== undefined;
    }
    case 'SPLUNK_OPAMP_ENABLED': {
      return splunkConfig(config)?.opamp !== undefined;
    }
    case 'SPLUNK_OPAMP_ENDPOINT': {
      return splunkConfig(config)?.opamp?.endpoint;
    }
    case 'SPLUNK_OPAMP_REMOTE_CONFIG': {
      return splunkConfig(config)?.opamp?.features?.remote_config === true;
    }
    case 'SPLUNK_ACCESS_TOKEN': {
      return undefined;
    }
    case 'SPLUNK_RUNTIME_METRICS_ENABLED': {
      return splunkConfig(config)?.runtime_metrics !== undefined;
    }
    case 'SPLUNK_RUNTIME_METRICS_COLLECTION_INTERVAL': {
      return splunkConfig(config)?.runtime_metrics?.collection_interval;
    }
    case 'SPLUNK_REDIS_INCLUDE_COMMAND_ARGS': {
      return splunkConfig(config)?.instrumentations?.redis
        ?.include_command_args;
    }
    case 'SPLUNK_GRAPHQL_RESOLVE_SPANS_ENABLED': {
      return splunkConfig(config)?.instrumentations?.graphql
        ?.resolve_spans_enabled;
    }
    default: {
      const instrumentationPrefix = 'OTEL_INSTRUMENTATION_';
      const instrumentationSuffix = '_ENABLED';
      if (
        key.startsWith(instrumentationPrefix) &&
        key.endsWith(instrumentationSuffix)
      ) {
        const shortName = key
          .substring(
            instrumentationPrefix.length,
            key.length - instrumentationSuffix.length
          )
          .toLowerCase();

        const instrumentation =
          splunkConfig(config)?.instrumentations?.[shortName];
        if (typeof instrumentation?.disabled === 'boolean')
          return !instrumentation.disabled;
      }

      return undefined;
    }
  }
}

export function configGetResource(): Resource {
  const resource = globalConfiguration?.resource;
  if (!resource) return emptyResource();

  const attributes =
    mergeResourceAttributesConfig(
      resource.attributes?.filter((attr) => attr.value !== null),
      resource.attributes_list
    ) ?? [];
  return resourceFromAttributes(
    Object.fromEntries(attributes.map((attr) => [attr.name, attr.value])),
    { schemaUrl: resource.schema_url ?? undefined }
  );
}

export function getConfigResourceDetection() {
  if (globalConfiguration === undefined) {
    return undefined;
  }

  return globalConfiguration.resource?.['detection/development'] ?? {};
}

export function configGetPropagators() {
  if (globalConfiguration === undefined) {
    return undefined;
  }

  const config = globalConfiguration.propagator;
  const entries = mergePropagatorCompositeConfig(
    config?.composite,
    config?.composite_list
  );
  return [...new Set(entries?.map((entry) => Object.keys(entry)[0]))];
}

export function configGetUriParameterCapture(): string[] {
  if (globalConfiguration === undefined) {
    return [];
  }

  return (
    splunkConfig(
      globalConfiguration
    )?.instrumentations?.http?.capture_uri_parameters?.slice() ?? []
  );
}

export function configGetSampler(): Sampler | undefined {
  if (!globalConfiguration) return undefined;
  return makeSampler(
    globalConfiguration.tracer_provider?.sampler ?? { parent_based: null }
  );
}

export function getConfigLogger() {
  return globalConfiguration?.logger_provider;
}

export function getConfigTracerProvider() {
  return globalConfiguration?.tracer_provider;
}

export function getConfigMeterProvider() {
  return globalConfiguration?.meter_provider;
}

export function getNonEmptyConfigVar(key: EnvVarKey): string | undefined {
  if (globalConfiguration === undefined) {
    return getNonEmptyEnvVar(key);
  }

  const value = fetchConfigValue(key, globalConfiguration);

  if (value == null) return undefined;

  return String(value);
}

export function getConfigBoolean(key: EnvVarKey, defaultValue = true): boolean {
  if (globalConfiguration === undefined) {
    return getEnvBoolean(key, defaultValue);
  }

  const value = fetchConfigValue(key, globalConfiguration);

  if (value == null) {
    return defaultValue;
  }

  if (typeof value !== 'boolean') {
    throw new Error(`Expected bool value, got ${typeof value}`);
  }

  return value;
}

export function getConfigNumber(
  key: EnvVarKey | EnvVarKey[],
  defaultValue: number
): number {
  if (globalConfiguration === undefined) {
    return getEnvNumber(key, defaultValue);
  }

  let value;

  if (Array.isArray(key)) {
    for (const k of key) {
      value = fetchConfigValue(k, globalConfiguration);

      if (value != null) {
        break;
      }
    }
  } else {
    value = fetchConfigValue(key, globalConfiguration);
  }

  if (value == null) {
    return defaultValue;
  }

  if (typeof value !== 'number') {
    throw new Error(`Expected number value, got ${typeof value}`);
  }

  return value;
}

function quoteEnvValue(value: string | number | boolean | null): string {
  return value === null ? 'null' : String(value);
}

// Builds the "Effective Environment Config" body mandated by the GDI
// specification (specification/opamp_datamodel.md). Only the required keys are
// reported. Each value reflects what is actually in effect at runtime: values
// reported by the components as they start (the effective-state holder) are
// preferred, since those capture programmatic options and runtime outcomes
// (e.g. the profiler failing to load). Anything not yet reported falls back to
// the distro's own configuration resolution so defaults are still applied.
function getEffectiveEnvironmentConfig(): string {
  const state = getEffectiveState();

  const entries: Array<[string, string | number | boolean | null]> = [
    // Endpoints are reported as the value the exporter actually started with.
    // When a signal's exporter never runs (disabled, or a non-OTLP exporter)
    // there is no active endpoint, so null is reported per spec rather than a
    // configured-but-unused value.
    ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', state.tracesEndpoint ?? null],
    ['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', state.metricsEndpoint ?? null],
    ['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', state.logsEndpoint ?? null],
    [
      'SPLUNK_PROFILER_ENABLED',
      state.profilerEnabled ??
        getConfigBoolean('SPLUNK_PROFILER_ENABLED', false),
    ],
    [
      'SPLUNK_PROFILER_MEMORY_ENABLED',
      state.memoryProfilerEnabled ??
        getConfigBoolean('SPLUNK_PROFILER_MEMORY_ENABLED', false),
    ],
    [
      'SPLUNK_SNAPSHOT_PROFILER_ENABLED',
      state.snapshotProfilerEnabled ??
        getConfigBoolean('SPLUNK_SNAPSHOT_PROFILER_ENABLED', false),
    ],
    [
      'SPLUNK_SNAPSHOT_PROFILER_SAMPLING_INTERVAL',
      state.snapshotSamplingInterval ??
        getConfigNumber('SPLUNK_SNAPSHOT_PROFILER_SAMPLING_INTERVAL', 1),
    ],
    [
      'SPLUNK_SNAPSHOT_SELECTION_PROBABILITY',
      state.snapshotSelectionProbability ??
        getConfigNumber(
          [
            'SPLUNK_SNAPSHOT_SELECTION_PROBABILITY',
            'SPLUNK_SNAPSHOT_SELECTION_RATE',
          ],
          DEFAULT_SNAPSHOT_SELECTION_PROBABILITY
        ),
    ],
    [
      'SPLUNK_PROFILER_CALL_STACK_INTERVAL',
      state.callStackInterval ??
        getConfigNumber('SPLUNK_PROFILER_CALL_STACK_INTERVAL', 1000),
    ],
    ['OTEL_CONFIG_FILE', null],
  ];

  return entries.map(([k, v]) => `${k}=${quoteEnvValue(v)}`).join('\n');
}

// Minimal structural views of the declarative schema, capturing only the
// fields the projection reads. The concrete schema types (SpanExporter,
// LogRecordProcessor, MetricReader, ...) are all assignable to these, so the
// projection can share one code path across signals.
interface OtlpExporterView {
  otlp_http?: { endpoint?: string | null } | null;
}

interface SignalProcessorView {
  batch?: { exporter?: OtlpExporterView };
  simple?: { exporter?: OtlpExporterView };
}

function projectExporterEndpoint(
  exporter: OtlpExporterView | undefined,
  signal: SignalName
) {
  if (exporter?.otlp_http === undefined) return undefined;
  return {
    otlp_http: {
      endpoint: configuredOtlpEndpoint(signal, exporter.otlp_http?.endpoint),
    },
  };
}

// Projects a span/log record processor (batch|simple) to a minimal form that
// keeps only the exporter endpoint(s). All active exporters are reported.
function projectSignalProcessor(
  processor: SignalProcessorView,
  signal: SignalName
): Record<string, object> | undefined {
  const out: Record<string, object> = {};

  for (const procType of ['batch', 'simple'] as const) {
    const exporter = projectExporterEndpoint(
      processor?.[procType]?.exporter,
      signal
    );
    if (exporter !== undefined) {
      out[procType] = { exporter };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function projectProcessorList(
  processors: SignalProcessorView[] | undefined,
  signal: SignalName
): object | undefined {
  if (processors === undefined) {
    return undefined;
  }

  const projected = processors
    .map((p) => projectSignalProcessor(p, signal))
    .filter((p): p is Record<string, object> => p !== undefined);

  return projected.length > 0 ? { processors: projected } : undefined;
}

function projectMeterProvider(config: DistroConfiguration): object | undefined {
  const readers = config.meter_provider?.readers;
  if (readers === undefined) {
    return undefined;
  }

  const projected = readers
    .map((reader) => {
      const exporter = projectExporterEndpoint(
        reader?.periodic?.exporter,
        'metrics'
      );
      return exporter !== undefined ? { periodic: { exporter } } : undefined;
    })
    .filter((r) => r !== undefined);

  return projected.length > 0 ? { readers: projected } : undefined;
}

// Projects the Splunk profiling config. Presence implies enabled; absent
// features are omitted, which the spec treats as disabled. Where a component
// reported its actual runtime outcome (e.g. the profiler failed to load), that
// outcome wins over what the file declared: a feature that did not actually
// start is dropped from the report.
function projectProfiling(config: DistroConfiguration): object | undefined {
  const profiling = splunkConfig(config)?.profiling;
  const state = getEffectiveState();

  // A feature is reported when the runtime says it is actually running, OR when
  // it is declared locally and no component reported it as stopped. The first
  // case surfaces remote-config enables that have no local declaration; the
  // second preserves declared config before any runtime outcome is recorded.
  const featureRunning = (
    configured: boolean,
    runtime: boolean | undefined
  ): boolean => runtime === true || (configured && runtime !== false);

  const cpuRunning = featureRunning(
    profiling?.always_on?.cpu_profiler !== undefined,
    state.profilerEnabled
  );
  const memoryRunning = featureRunning(
    profiling?.always_on?.memory_profiler !== undefined,
    state.memoryProfilerEnabled
  );
  const callgraphsRunning = featureRunning(
    profiling?.callgraphs !== undefined,
    state.snapshotProfilerEnabled
  );

  const alwaysOn: Record<string, unknown> = {};
  if (cpuRunning) {
    alwaysOn.cpu_profiler = {
      // Prefer the interval the profiler actually started with; otherwise fill
      // the default sampling interval when omitted from the file.
      sampling_interval:
        state.callStackInterval ??
        profiling?.always_on?.cpu_profiler?.sampling_interval ??
        1000,
    };
  }
  // The memory profiler only runs alongside the CPU profiler.
  if (memoryRunning && cpuRunning) {
    alwaysOn.memory_profiler = profiling?.always_on?.memory_profiler ?? {};
  }

  const profilingOut: Record<string, unknown> = {};
  if (Object.keys(alwaysOn).length > 0) {
    profilingOut.always_on = alwaysOn;
  }
  // The runtime treats snapshot profiling as enabled whenever a callgraphs key
  // is present, including a bare `callgraphs:` that YAML parses as null (see
  // SPLUNK_SNAPSHOT_PROFILER_ENABLED). Match that here so a config relying on
  // default snapshot settings is not reported as inactive.
  if (callgraphsRunning) {
    profilingOut.callgraphs = {
      // Default the sampling interval (matching startSnapshotProfiling) when it
      // is absent, e.g. for a bare callgraphs block.
      sampling_interval:
        state.snapshotSamplingInterval ??
        profiling?.callgraphs?.sampling_interval ??
        1,
      selection_probability:
        state.snapshotSelectionProbability ??
        profiling?.callgraphs?.selection_probability ??
        DEFAULT_SNAPSHOT_SELECTION_PROBABILITY,
    };
  }

  return Object.keys(profilingOut).length > 0
    ? { splunk: { profiling: profilingOut } }
    : undefined;
}

// Builds the "Effective Declarative Config" body mandated by the GDI
// specification (specification/opamp_datamodel.md): a minimal, filtered view of
// the loaded declarative config containing only the required fields. Values are
// sourced from the already env-substituted globalConfiguration, so config
// templates are reported as their evaluated values.
function getEffectiveDeclarativeConfig(
  configFilePath: string | undefined
): string {
  const config: DistroConfiguration = globalConfiguration ?? {};

  // A signal pipeline can be declared in the file yet disabled via the
  // programmatic API or an env var, in which case it never starts and must not
  // appear in the report. A signal is dropped only when a component explicitly
  // recorded it as disabled; when nothing was recorded (state is empty) the
  // declared provider is included.
  const state = getEffectiveState();
  const tracerProvider =
    state.tracingEnabled === false
      ? undefined
      : projectProcessorList(config.tracer_provider?.processors, 'traces');
  const meterProvider =
    state.metricsEnabled === false ? undefined : projectMeterProvider(config);
  const loggerProvider =
    state.loggingEnabled === false
      ? undefined
      : projectProcessorList(config.logger_provider?.processors, 'logs');
  const distribution = projectProfiling(config);

  const doc: Record<string, unknown> = {
    otel_config_file: configFilePath ?? null,
  };

  if (tracerProvider !== undefined) {
    doc.tracer_provider = tracerProvider;
  }
  if (meterProvider !== undefined) {
    doc.meter_provider = meterProvider;
  }
  if (loggerProvider !== undefined) {
    doc.logger_provider = loggerProvider;
  }
  if (distribution !== undefined) {
    doc.distribution = distribution;
  }

  return stringifyYaml(doc);
}

export function getLoadedConfigurationString(): {
  type: 'yaml' | 'env';
  name: string;
  content: string;
} {
  if (globalConfiguration !== undefined) {
    const configFilePath = getNonEmptyEnvVar('OTEL_CONFIG_FILE');
    return {
      type: 'yaml',
      name: configFilePath ?? 'config.yaml',
      content: getEffectiveDeclarativeConfig(configFilePath),
    };
  }

  return {
    type: 'env',
    name: 'environment',
    content: getEffectiveEnvironmentConfig(),
  };
}
