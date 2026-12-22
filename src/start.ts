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

import {
  findAttribute,
  defaultServiceName,
  getEnvArray,
  getNonEmptyEnvVar,
  parseEnvBooleanString,
  parseLogLevel,
  toDiagLogLevel,
} from './utils';
import { startMetrics, StartMetricsOptions } from './metrics';
import { StartProfilingOptions } from './profiling';
import { ProfilingController } from './profiling/ProfilingController';
import type { EnvVarKey, LogLevel } from './types';
import { startTracing, stopTracing, type StartTracingOptions } from './tracing';
import {
  getInstrumentationMeterProvider,
  parseOptionsAndConfigureInstrumentations,
} from './instrumentations';
import { diag, DiagConsoleLogger, DiagLogLevel } from '@opentelemetry/api';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { StartLoggingOptions, startLogging } from './logging';
import { startOpAMP, type StartOpAMPOptions, type OpAMPHandle } from './opamp';
import {
  getEffectiveState,
  recordEffectiveState,
} from './opamp/effective-state';
import { startSecureapp } from './secureapp';
import type { StartSecureappOptions } from './secureapp/types';
import { Resource } from '@opentelemetry/resources';
import { getDetectedResource } from './resource';
import {
  isSnapshotProfilingEnabled,
  startSnapshotProfiling,
  stopSnapshotProfiling,
} from './tracing/snapshots/Snapshots';
import {
  getNonEmptyConfigVar,
  getConfigBoolean,
  hasDeclarativeConfig,
  registerInstrumentationConfig,
  setGlobalConfiguration,
} from './configuration';
import {
  type DistroConfiguration,
  loadConfigurationFile,
} from './configuration/file';
import { extname } from 'node:path';

export interface Options {
  accessToken: string;
  endpoint: string;
  realm: string;
  serviceName: string;
  logLevel?: LogLevel;
  resource?: (detectedResource: Resource) => Resource;
  // Signal-specific configuration options:
  metrics: boolean | StartMetricsOptions;
  profiling: boolean | StartProfilingOptions;
  tracing: boolean | StartTracingOptions;
  logging: boolean | StartLoggingOptions;
  opamp: boolean | StartOpAMPOptions;
  secureapp: boolean | StartSecureappOptions;
}

interface RunningState {
  metrics: ReturnType<typeof startMetrics> | null;
  profilingController: ProfilingController | null;
  stopTracing?: typeof stopTracing;
  logging: ReturnType<typeof startLogging> | null;
  opamp: OpAMPHandle | null;
  secureapp: ReturnType<typeof startSecureapp> | null;
  unregisterConfigProvider?: () => void;
}

const running: RunningState = {
  metrics: null,
  profilingController: null,
  logging: null,
  opamp: null,
  secureapp: null,
};

function isFeatureEnabled<T>(
  option: T | undefined | null,
  envVar: EnvVarKey,
  def: boolean
) {
  return option ?? parseEnvBooleanString(getNonEmptyConfigVar(envVar)) ?? def;
}

export const start = (options: Partial<Options> = {}) => {
  startSdk(options, false);
};

export const startAutoInstrumentation = () => startSdk({}, true);

function startSdk(options: Partial<Options>, autoInstrument: boolean) {
  if (
    running.logging ||
    running.metrics ||
    running.profilingController ||
    running.stopTracing
  ) {
    throw new Error('Splunk APM already started');
  }

  const configFilePath = getNonEmptyEnvVar('OTEL_CONFIG_FILE');
  let configuration: DistroConfiguration | undefined;
  let diagnosticLevel: DiagLogLevel | undefined;
  function configureDiagnostics(value?: string) {
    const level = options.logLevel
      ? toDiagLogLevel(options.logLevel)
      : parseLogLevel(value);
    if (level !== DiagLogLevel.NONE && level !== diagnosticLevel)
      diag.setLogger(new DiagConsoleLogger(), level);
    diagnosticLevel = level;
  }

  if (configFilePath) {
    if (!['.yaml', '.yml'].includes(extname(configFilePath))) {
      throw new Error(
        `OpenTelemetry configuration file must have a .yaml or .yml extension: ${configFilePath}`
      );
    }
    try {
      configuration = loadConfigurationFile(
        configFilePath,
        configureDiagnostics
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes(configFilePath))
        throw error;
      throw new Error(
        `Invalid OpenTelemetry configuration file ${configFilePath}: ${error instanceof Error ? error.message : error}`
      );
    }
    if (configuration.disabled === true) return false;
  }

  if (autoInstrument) {
    const packages = configuration
      ? configuration.distribution?.splunk?.package_name_filter
      : getEnvArray('SPLUNK_AUTOINSTRUMENT_PACKAGE_NAMES');
    if (packages && !packages.includes(defaultServiceName())) return false;
  }

  if (configuration) setGlobalConfiguration(configuration);
  try {
    configureDiagnostics(getNonEmptyConfigVar('OTEL_LOG_LEVEL'));
    startSignals(options);
    return true;
  } catch (error) {
    void stop().catch((err) =>
      diag.warn('Error shutting down after SDK startup failed', err)
    );
    throw error;
  }
}

function startSignals(options: Partial<Options>) {
  const envResource = getDetectedResource();

  const serviceName =
    options.serviceName ||
    getNonEmptyConfigVar('OTEL_SERVICE_NAME') ||
    findAttribute(envResource, ATTR_SERVICE_NAME);

  if (!serviceName) {
    diag.warn(
      'service.name attribute is not set, your service is unnamed and will be difficult to identify. ' +
        'Set your service name using the OTEL_RESOURCE_ATTRIBUTES environment variable. ' +
        'E.g. OTEL_RESOURCE_ATTRIBUTES="service.name=<YOUR_SERVICE_NAME_HERE>"'
    );
  }

  const {
    tracingOptions,
    loggingOptions,
    profilingOptions,
    metricsOptions,
    opampOptions,
    secureappOptions,
  } = parseOptionsAndConfigureInstrumentations(options);
  running.unregisterConfigProvider = registerInstrumentationConfig();

  // Remote configuration requires OpAMP (the transport) and its own opt-in
  // flag. When enabled, server-pushed config can start/stop profiling at
  // runtime via the ProfilingController's apply() callback.
  const opampEnabled = Boolean(
    isFeatureEnabled(options.opamp, 'SPLUNK_OPAMP_ENABLED', false)
  );
  const remoteConfigEnabled =
    opampEnabled && getConfigBoolean('SPLUNK_OPAMP_REMOTE_CONFIG', false);

  const profilerEnabled = Boolean(
    isFeatureEnabled(options.profiling, 'SPLUNK_PROFILER_ENABLED', false)
  );

  // The ProfilingController always owns the always-on profiler lifecycle.
  // startInitial() starts it per the local config (or records the disabled
  // effective state when off), and when remote config is enabled a later
  // server push can stop/restart it through apply(). Without remote config the
  // controller simply never receives an apply() — same start path, one teardown.
  const controller = new ProfilingController(profilingOptions);
  controller.startInitial(profilerEnabled);
  running.profilingController = controller;

  // The memory profiler reports through the metrics pipeline, whose
  // MeterProvider is built once here at startup. When remote config is enabled
  // it can turn the memory profiler on at any time, so default the pipeline on
  // now — otherwise a later remote enable would have nowhere to report. When
  // remote config is off, only default it on when the memory profiler actually
  // started. An explicit SPLUNK_METRICS_ENABLED still wins over this default.
  const metricsEnabledByDefault =
    remoteConfigEnabled || getEffectiveState().memoryProfilerEnabled === true;

  if (isSnapshotProfilingEnabled()) {
    startSnapshotProfiling({
      endpoint: profilingOptions.endpoint,
      serviceName: profilingOptions.serviceName,
      resource: profilingOptions.resource,
    });
  } else if (remoteConfigEnabled) {
    // Pre-register an inactive snapshot profiler so callgraphs can be toggled
    // on at runtime — tracer-provider span processors are immutable once built,
    // so the processor must be registered before tracing starts.
    //
    // This also installs the profiling context manager before startTracing runs
    // below. That is what lets a *later* remote-config CPU enable produce
    // trace-correlated profiles: by the time tracing claims the global context
    // manager it sees the profiling one already set and defers, so the runtime
    // startProfiling never hits the "tracing owns the context manager" path.
    startSnapshotProfiling({
      endpoint: profilingOptions.endpoint,
      serviceName: profilingOptions.serviceName,
      resource: profilingOptions.resource,
      active: false,
    });
  } else {
    recordEffectiveState({ snapshotProfilerEnabled: false });
  }

  // isFeatureEnabled returns the option object itself when a signal is
  // configured via an options object, so coerce to a plain boolean.
  const tracingEnabled = Boolean(
    isFeatureEnabled(options.tracing, 'SPLUNK_TRACING_ENABLED', true)
  );
  recordEffectiveState({ tracingEnabled });
  const secureappEnabled = isFeatureEnabled(
    options.secureapp,
    'SPLUNK_SECUREAPP_AGENT_ENABLED',
    false
  );

  const loggingEnabled = Boolean(
    isFeatureEnabled(
      options.logging,
      'SPLUNK_AUTOMATIC_LOG_COLLECTION',
      false
    ) || secureappEnabled
  );
  recordEffectiveState({ loggingEnabled });
  if (loggingEnabled) {
    running.logging = startLogging(loggingOptions);
  }

  if (secureappEnabled) {
    running.secureapp = startSecureapp(secureappOptions) ?? null;
  }

  const metricsEnabled = Boolean(
    isFeatureEnabled(
      options.metrics,
      'SPLUNK_METRICS_ENABLED',
      metricsEnabledByDefault
    )
  );
  recordEffectiveState({ metricsEnabled });
  if (metricsEnabled) {
    running.metrics = startMetrics(metricsOptions);
  } else if (remoteConfigEnabled) {
    // The memory profiler reports through the metrics pipeline. With metrics
    // explicitly off, a later remote enable of memory_profiler would report
    // APPLIED yet emit nothing, since there is no MeterProvider to report
    // through. Warn so the silent no-op is diagnosable.
    diag.warn(
      'Remote configuration is enabled but metrics are disabled; ' +
        'a remotely-enabled memory profiler will not emit any data. ' +
        'Enable metrics (SPLUNK_METRICS_ENABLED=true) to allow it to report.'
    );
  }

  // A file can configure propagation without declaring a tracer provider.
  if (tracingEnabled || hasDeclarativeConfig()) {
    // Instrumentation setup can throw after tracing has installed globals.
    running.stopTracing = stopTracing;
    startTracing(tracingOptions, {
      enableTracerProvider: tracingEnabled,
      enableInstrumentations:
        tracingEnabled || loggingEnabled || metricsEnabled,
      meterProvider: getInstrumentationMeterProvider(),
    });
  }

  // Start OpAMP last so that, by the time it builds its first effective-config
  // report, every component has recorded the configuration it actually started
  // with (endpoints, profiler state, etc.) into the effective-state holder.
  if (opampEnabled) {
    if (remoteConfigEnabled) {
      opampOptions.applyRemoteConfig = (cfg) =>
        controller.applyRemoteConfiguration(cfg);
    }
    running.opamp = startOpAMP(opampOptions);
  }
}

const pendingShutdowns = new Set<Promise<PromiseSettledResult<void>[]>>();

export const stop = async () => {
  const {
    opamp,
    stopTracing: stopRunningTracing,
    logging,
    metrics,
    profilingController,
    secureapp,
    unregisterConfigProvider,
  } = running;
  running.opamp = null;
  running.stopTracing = undefined;
  running.logging = null;
  running.metrics = null;
  running.profilingController = null;
  running.secureapp = null;
  running.unregisterConfigProvider = undefined;

  const shutdowns: (() => void | Promise<void>)[] = [];
  if (opamp) shutdowns.push(() => opamp.stop());
  if (stopRunningTracing) shutdowns.push(stopRunningTracing);
  if (logging) shutdowns.push(() => logging.stop());
  if (metrics) shutdowns.push(() => metrics.stop());

  // An inactive snapshot profiler still owns a collection timer.
  shutdowns.push(stopSnapshotProfiling);
  if (profilingController) shutdowns.push(() => profilingController.stopAll());

  // Keep the successful return value limited to the original asynchronous stops.
  const signalCount = shutdowns.length;
  if (secureapp) shutdowns.push(() => secureapp.stop());
  if (unregisterConfigProvider) shutdowns.push(unregisterConfigProvider);

  const previous = [...pendingShutdowns];
  const current = Promise.allSettled(
    shutdowns.map(async (shutdown) => shutdown())
  );
  pendingShutdowns.add(current);
  try {
    const [results, ...earlierResults] = await Promise.all([
      current,
      ...previous,
    ]);
    const failures: unknown[] = [];
    for (const result of [...earlierResults.flat(), ...results]) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, 'Multiple telemetry shutdowns failed');
    }

    return results
      .slice(0, signalCount)
      .filter((result) => result.status === 'fulfilled')
      .map((result) => result.value);
  } finally {
    pendingShutdowns.delete(current);
  }
};
