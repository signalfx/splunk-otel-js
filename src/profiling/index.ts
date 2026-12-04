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

import { context, diag } from '@opentelemetry/api';
import type { ContextManager } from '@opentelemetry/api';
import { Resource, resourceFromAttributes } from '@opentelemetry/resources';
import {
  defaultServiceName,
  ensureResourcePath,
  findAttribute,
} from '../utils';
import {
  configGetResource,
  getConfigBoolean,
  getConfigNumber,
  getNonEmptyConfigVar,
} from '../configuration';
import {
  recordCpuProfilerMetrics,
  recordHeapProfilerMetrics,
} from '../metrics/debug_metrics';
import { getDetectedResource } from '../resource';
import {
  getEffectiveState,
  recordEffectiveState,
} from '../opamp/effective-state';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import type {
  HeapProfile,
  MemoryProfilingOptions,
  ProfilingExporter,
  ProfilingExtension,
  NativeProfilingOptions,
  ProfilingOptions,
  StartProfilingOptions,
  ContextSamplingExtension,
  SignalSamplingExtension,
} from './types';
import { V8InterruptProfilingContextManager } from './V8InterruptProfilingContextManager';
import { SigprofProfilingContextManager } from './SigprofProfilingContextManager';
import { OtlpHttpProfilingExporter } from './OtlpHttpProfilingExporter';
import { logProfilingError, logProfilingWarning } from './diagnostics';
import { isTracingContextManagerEnabled } from '../tracing';

export type { StartProfilingOptions, ProfilingOptions };

const DEFAULT_CALLSTACK_INTERVAL_MS = 1_000;
const MAX_SAMPLING_INTERVAL_MICROSECONDS = 0x7fff_ffff; // V8 takes a signed int32.
export const DEFAULT_COLLECTION_INTERVAL_MS = 30_000;
const MAX_COLLECTION_INTERVAL_MS = 10 * 60_000;

export function capCollectionIntervalMs(intervalMs: number): number {
  return typeof intervalMs === 'number'
    ? Math.min(intervalMs, MAX_COLLECTION_INTERVAL_MS)
    : DEFAULT_COLLECTION_INTERVAL_MS;
}

export function toSamplingIntervalMicroseconds(
  intervalMs: number | undefined,
  fallbackMs = DEFAULT_CALLSTACK_INTERVAL_MS
): number {
  // An invalid setting should not select the fastest sampling rate.
  const ms =
    typeof intervalMs === 'number' && intervalMs > 0 ? intervalMs : fallbackMs;
  return Math.min(
    MAX_SAMPLING_INTERVAL_MICROSECONDS,
    Math.max(1, Math.round(ms * 1_000))
  );
}

export function getEffectiveSamplingIntervalMs(
  extension: ProfilingExtension,
  handle: number
): number | undefined {
  const micros = extension.getSamplingIntervalMicroseconds(handle);
  return micros === undefined ? undefined : micros / 1_000;
}

/* The following are wrappers around native functions to give more context to profiling samples. */
function extStopProfiling(handle: number, extension: ProfilingExtension) {
  diag.debug('profiling: Stopping');
  return extension.stop(handle);
}

function extStopMemoryProfiling(extension: ProfilingExtension) {
  return extension.stopMemoryProfiling();
}

function extStartProfiling(
  extension: ProfilingExtension,
  opts: NativeProfilingOptions
): number {
  diag.debug('profiling: Starting');
  return extension.start(opts);
}

function extStartMemoryProfiling(
  extension: ProfilingExtension,
  options?: MemoryProfilingOptions
) {
  return extension.startMemoryProfiling(options);
}

function extCollectHeapProfile(
  extension: ProfilingExtension
): HeapProfile | null {
  return extension.collectHeapProfile();
}

function extCollectCpuProfile(handle: number, extension: ProfilingExtension) {
  diag.debug('profiling: Collecting CPU profile');
  return extension.collect(handle);
}

export function defaultExporterFactory(
  options: ProfilingOptions
): ProfilingExporter[] {
  const endpoint =
    ensureResourcePath(options.endpoint, '/v1/logs') ?? options.endpoint;
  const exporters: ProfilingExporter[] = [
    new OtlpHttpProfilingExporter({
      endpoint,
      resource: options.resource,
      instrumentationSource: 'continuous',
    }),
  ];

  return exporters;
}

type SamplingMode = 'compatibility' | 'v8_interrupt' | 'signal';
let installedSamplingMode: SamplingMode | undefined;

export function isProfilingContextManagerSet(): boolean {
  return installedSamplingMode !== undefined;
}

export function ensureProfilingContextManager(
  backend = loadSamplingBackend()
): ProfilingExtension | undefined {
  if (!backend) return undefined;
  const { mode, extension } = backend;
  if (installedSamplingMode === mode) return extension;

  if (isTracingContextManagerEnabled()) {
    logProfilingError(
      `${mode} sampling must be started before tracing. Start both together with start().`
    );
    return undefined;
  }

  let manager: ContextManager | undefined;
  try {
    // Load the vendored async_hooks manager only in compatibility mode.
    if (mode === 'signal') {
      manager = new SigprofProfilingContextManager(
        extension as SignalSamplingExtension
      );
    } else if (mode === 'v8_interrupt') {
      manager = new V8InterruptProfilingContextManager(
        extension as ContextSamplingExtension
      );
    } else {
      const { SpanActivationRecordingContextManager } =
        require('./compatibility/SpanActivationRecordingContextManager') as typeof import('./compatibility/SpanActivationRecordingContextManager');
      manager = new SpanActivationRecordingContextManager(extension);
    }
    if (context.setGlobalContextManager(manager.enable())) {
      installedSamplingMode = mode;
      return extension;
    }
    logProfilingError(
      `${mode} sampling requires its context manager to be registered before tracing or another global context manager.`
    );
  } catch (error) {
    logProfilingError(`Unable to install the ${mode} context manager.`, error);
  }
  try {
    manager?.disable();
  } catch (error) {
    logProfilingError(
      `Unable to disable the unregistered ${mode} context manager.`,
      error
    );
  }
  return undefined;
}

function profilingUnavailable() {
  // A rejected second start can share the name of a running native profiler.
  if (!getEffectiveState().profilerEnabled) {
    recordEffectiveState({
      profilerEnabled: false,
      memoryProfilerEnabled: false,
    });
  }
  return { started: false, memoryStarted: false, stop: async () => {} };
}

export function startProfiling(options: ProfilingOptions) {
  const backend = loadSamplingBackend();
  if (!backend) return profilingUnavailable();
  const { mode, extension } = backend;

  if (mode === 'compatibility' && isTracingContextManagerEnabled()) {
    logProfilingWarning(
      'Tracing already owns the context manager. Compatibility profiling will collect stacks without span IDs. Start profiling and tracing together for trace correlation.'
    );
  } else if (!ensureProfilingContextManager(backend)) {
    return profilingUnavailable();
  }

  const samplingIntervalMicroseconds = toSamplingIntervalMicroseconds(
    options.callstackInterval
  );
  const collectionIntervalMs = capCollectionIntervalMs(
    options.collectionDuration
  );
  let handle: number;
  try {
    handle = extStartProfiling(extension, {
      name: 'splunk-otel-js-profiler',
      samplingIntervalMicroseconds,
      collectionIntervalMs,
      maxSampleCutoffDelayMicroseconds: Math.floor(
        samplingIntervalMicroseconds / 2
      ),
      recordDebugInfo: false,
    });
  } catch (error) {
    logProfilingError(`Unable to start the ${mode} CPU profiler.`, error);
    return profilingUnavailable();
  }
  if (!Number.isInteger(handle) || handle < 0) {
    logProfilingError(`The ${mode} CPU profiler returned an invalid handle.`);
    return profilingUnavailable();
  }

  let memoryStarted = false;
  if (options.memoryProfilingEnabled) {
    try {
      extStartMemoryProfiling(extension, options.memoryProfilingOptions);
      memoryStarted = true;
    } catch (error) {
      logProfilingError('Unable to start memory profiling.', error);
    }
  }
  recordEffectiveState({
    profilerEnabled: true,
    callStackInterval: getEffectiveSamplingIntervalMs(extension, handle),
    memoryProfilerEnabled: memoryStarted,
  });

  let running = true;
  let cpuSamplesCollectInterval: NodeJS.Timeout | undefined;
  let memSamplesCollectInterval: NodeJS.Timeout | undefined;
  let exporters: ProfilingExporter[] = [];

  async function stop() {
    if (!running) return;
    running = false;
    clearImmediate(setup);
    clearInterval(cpuSamplesCollectInterval);
    clearInterval(memSamplesCollectInterval);
    recordEffectiveState({
      profilerEnabled: false,
      memoryProfilerEnabled: false,
    });
    if (memoryStarted) {
      try {
        extStopMemoryProfiling(extension);
      } catch (error) {
        logProfilingError('Unable to stop memory profiling.', error);
      }
    }
    try {
      const profile = extStopProfiling(handle, extension);
      if (profile) await sendToExporters(exporters, (e) => e.send(profile));
    } catch (error) {
      logProfilingError('Unable to stop CPU profiling.', error);
    }
  }

  // A custom exporter factory may load instrumented modules such as gRPC.
  // Run it after tracing has had a chance to install its instrumentation.
  const setup = setImmediate(() => {
    try {
      exporters = options.exporterFactory(options);
    } catch (error) {
      logProfilingError('Unable to initialize the profiling exporters.', error);
      void stop();
      return;
    }
    if (!running) return;
    cpuSamplesCollectInterval = setInterval(async () => {
      try {
        const profile = extCollectCpuProfile(handle, extension);
        if (profile) {
          recordCpuProfilerMetrics(profile);
          await sendToExporters(exporters, (e) => e.send(profile));
        }
      } catch (error) {
        logProfilingError('Unable to collect the CPU profile.', error);
        // Native collection can fail while restarting the next sampling window.
        await stop();
      }
    }, collectionIntervalMs);

    cpuSamplesCollectInterval.unref();

    if (memoryStarted) {
      memSamplesCollectInterval = setInterval(async () => {
        try {
          const profile = extCollectHeapProfile(extension);
          if (profile) {
            recordHeapProfilerMetrics(profile);
            await sendToExporters(exporters, (e) => e.sendHeapProfile(profile));
          }
        } catch (error) {
          logProfilingError('Unable to collect the heap profile.', error);
        }
      }, collectionIntervalMs);

      memSamplesCollectInterval.unref();
    }
  });

  return {
    get started() {
      return running;
    },
    memoryStarted,
    stop,
  };
}

function sendToExporters(
  exporters: ProfilingExporter[],
  send: (exporter: ProfilingExporter) => Promise<void>
) {
  return Promise.all(
    exporters.map(async (exporter) => {
      try {
        await send(exporter);
      } catch (error) {
        logProfilingError('Unable to export the profile.', error);
      }
    })
  );
}

function unsupportedSignalRuntimeOptions(): string[] {
  const variables: Record<string, unknown> = process.config.variables;
  return [
    'v8_enable_pointer_compression',
    'v8_enable_sandbox',
    'v8_enable_map_packing',
  ].filter((option) => {
    const value = variables[option];
    // Node can omit disabled options, notably map packing. The string '0'
    // also means disabled; unrecognized values exclude the raw signal reader.
    return (
      value !== undefined && value !== 0 && value !== '0' && value !== false
    );
  });
}

function loadSamplingBackend():
  | { mode: SamplingMode; extension: ProfilingExtension }
  | undefined {
  const override =
    process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER?.trim().toLowerCase() ||
    undefined;
  if (
    override !== undefined &&
    override !== 'compatibility' &&
    override !== 'v8_interrupt' &&
    override !== 'signal'
  ) {
    logProfilingError(
      `Invalid SPLUNK_PROFILER_CONTEXT_SAMPLER value "${override}". Expected compatibility, v8_interrupt, or signal.`
    );
    return undefined;
  }
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const fallbackMode = nodeMajor < 24 ? 'compatibility' : 'v8_interrupt';
  let mode: SamplingMode = override ?? fallbackMode;
  let extension: ProfilingExtension;
  const loadError = override
    ? `${override} sampling was requested but could not be loaded.`
    : 'Unable to load extension. Profiling data will not be reported';
  try {
    const addon = require('../native_ext');
    const signalPlatform =
      process.platform === 'linux' || process.platform === 'darwin';
    if (
      override === 'signal' ||
      (override === undefined && nodeMajor >= 24 && signalPlatform)
    ) {
      const unsupportedOptions = unsupportedSignalRuntimeOptions();
      const signalExtension = addon.signalSampling as
        | SignalSamplingExtension
        | undefined;
      // isSupported describes the compiled signal reader. Check the host's
      // layout options too before selecting its manager or registering ALS.
      const signalSupported =
        nodeMajor >= 24 &&
        signalPlatform &&
        unsupportedOptions.length === 0 &&
        typeof signalExtension?.setContextStorage === 'function' &&
        typeof signalExtension.clearContextStorage === 'function' &&
        typeof signalExtension.registerContext === 'function' &&
        typeof signalExtension.isSupported === 'function' &&
        signalExtension.isSupported() === true;
      if (signalSupported) {
        mode = 'signal';
      } else {
        mode = fallbackMode;
        const reason = unsupportedOptions.length
          ? `unsupported V8 options: ${unsupportedOptions.join(', ')}`
          : 'the native signal reader is unavailable on this runtime';
        diag.info(
          `profiling: signal sampling is not supported (${reason}); falling back to ${mode} sampling.`
        );
      }
    }
    diag.debug('profiling: Loading %s sampling backend', mode);
    if (mode === 'signal') {
      extension = addon.signalSampling;
    } else if (mode === 'v8_interrupt') {
      const contextExtension = addon.contextSampling as
        | ContextSamplingExtension
        | undefined;
      if (
        nodeMajor < 24 ||
        typeof contextExtension?.setContextStorage !== 'function'
      ) {
        logProfilingError(
          loadError,
          `The installed native extension does not support ${mode} sampling. Rebuild it for Node.js 24 or newer.`
        );
        return undefined;
      }
      extension = contextExtension;
    } else {
      if (!addon.profiling) {
        logProfilingError(
          loadError,
          `The installed native extension does not support ${mode} sampling.`
        );
        return undefined;
      }
      extension = addon.profiling;
    }
  } catch (e) {
    logProfilingError(loadError, e);
    return undefined;
  }

  // The global context manager remains installed across SDK stop/start. Its
  // token representation must continue to match every native profiler.
  if (installedSamplingMode !== undefined && installedSamplingMode !== mode) {
    logProfilingError(
      `Cannot change SPLUNK_PROFILER_CONTEXT_SAMPLER after the ${installedSamplingMode} context manager has been installed. Restart the process to select another sampler.`
    );
    return undefined;
  }
  return { mode, extension };
}

export function loadExtension(): ProfilingExtension | undefined {
  return loadSamplingBackend()?.extension;
}

export function noopExtension(): ProfilingExtension {
  return {
    getOrCreateCpuProfiler: (_options: NativeProfilingOptions) => -1,
    getSamplingIntervalMicroseconds: (_handle: number) => undefined,
    startCpuProfiler: (_handle: number) => false,
    addTraceIdFilter: (_handle: number, _traceId: string) => false,
    removeTraceIdFilter: (_handle: number, _traceId: string) => {},
    start: (_options: NativeProfilingOptions) => -1,
    stop: (_handle: number) => null,
    collect: (_handle: number) => null,
    enterContext: (_context: unknown, _traceId: string, _spanId: string) => {},
    exitContext: (_context: unknown) => {},
    startMemoryProfiling: (_options?: MemoryProfilingOptions) => {},
    stopMemoryProfiling: () => {},
    collectHeapProfile: () => null,
  };
}

export function _setDefaultOptions(
  options: StartProfilingOptions = {}
): ProfilingOptions {
  const endpoint =
    options.endpoint ||
    getNonEmptyConfigVar('SPLUNK_PROFILER_LOGS_ENDPOINT') ||
    getNonEmptyConfigVar('OTEL_EXPORTER_OTLP_ENDPOINT') ||
    'http://localhost:4318';

  const envResource = getDetectedResource();

  const serviceName = String(
    options.serviceName ||
      getNonEmptyConfigVar('OTEL_SERVICE_NAME') ||
      findAttribute(envResource, ATTR_SERVICE_NAME) ||
      defaultServiceName()
  );

  const resourceFactory = options.resourceFactory || ((r: Resource) => r);

  const resource = resourceFactory(
    envResource.merge(configGetResource())
  ).merge(
    resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
    })
  );

  const memoryProfilingEnabled =
    options.memoryProfilingEnabled ??
    getConfigBoolean('SPLUNK_PROFILER_MEMORY_ENABLED', false);

  return {
    serviceName,
    endpoint,
    callstackInterval:
      options.callstackInterval ??
      getConfigNumber(
        'SPLUNK_PROFILER_CALL_STACK_INTERVAL',
        DEFAULT_CALLSTACK_INTERVAL_MS
      ),
    collectionDuration: capCollectionIntervalMs(
      options.collectionDuration ||
        getConfigNumber(
          'SPLUNK_CPU_PROFILER_COLLECTION_INTERVAL',
          DEFAULT_COLLECTION_INTERVAL_MS
        )
    ),
    resource,
    exporterFactory: options.exporterFactory ?? defaultExporterFactory,
    memoryProfilingEnabled,
    memoryProfilingOptions: options.memoryProfilingOptions,
  };
}

export const allowedProfilingOptions = [
  'callstackInterval',
  'collectionDuration',
  'endpoint',
  'accessToken',
  'resourceFactory',
  'serviceName',
  'exporterFactory',
  'memoryProfilingEnabled',
  'memoryProfilingOptions',
];
