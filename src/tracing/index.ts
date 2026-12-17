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

import { strict as assert } from 'assert';

import {
  context,
  diag,
  type MeterProvider,
  propagation,
  trace,
  type TracerProvider,
} from '@opentelemetry/api';
import {
  TracerProvider as SdkTracerProvider,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import type { StartTracingOptions, TracingOptions } from './types';
import { isProfilingContextManagerSet } from '../profiling';
import {
  isSnapshotProfilingActive,
  registerSnapshotPropagator,
  snapshotSpanProcessor,
  unregisterSnapshotPropagator,
} from './snapshots/Snapshots';
import {
  DEFAULT_SNAPSHOT_SELECTION_PROBABILITY,
  SnapshotPropagator,
} from './snapshots';
import { CompositePropagator } from '@opentelemetry/core';
import { getConfigNumber } from '../configuration';

export type { StartTracingOptions, TracingOptions };

// Instrumentation hooks can outlive shutdown, so the tracer provider starts once.
let tracerProviderStarted = false;
let tracingContextManagerEnabled = false;
let ownsPropagator = false;
let sdkProvider: SdkTracerProvider | undefined;
let registeredProvider: TracerProvider | undefined;
let unregisterInstrumentations: (() => void) | null = null;

export function isTracingContextManagerEnabled(): boolean {
  return tracingContextManagerEnabled;
}

function createTracerProvider(
  options: TracingOptions,
  snapshotProcessor?: SpanProcessor
) {
  const configuredProcessors =
    options.tracerConfig.spanProcessors ??
    options.spanProcessorFactory(options);
  const spanProcessors = Array.isArray(configuredProcessors)
    ? [...configuredProcessors]
    : [configuredProcessors];

  if (snapshotProcessor) spanProcessors.push(snapshotProcessor);
  return new SdkTracerProvider({
    ...options.tracerConfig,
    spanProcessors,
  });
}

interface TracingSetupOptions {
  enableTracerProvider?: boolean;
  enableInstrumentations?: boolean;
  meterProvider?: MeterProvider;
}

export function startTracing(
  options: TracingOptions,
  {
    enableTracerProvider = true,
    enableInstrumentations = true,
    meterProvider,
  }: TracingSetupOptions = {}
): boolean {
  if (enableTracerProvider)
    assert(!tracerProviderStarted, 'Splunk APM already started');

  let propagator = options.propagatorFactory(options);
  const snapshotProcessor = enableTracerProvider
    ? snapshotSpanProcessor()
    : undefined;
  if (enableTracerProvider) {
    sdkProvider = createTracerProvider(options, snapshotProcessor);
    tracerProviderStarted = true;
  }
  // A registered snapshot processor needs its propagator even while awaiting
  // activation through remote configuration.
  if (snapshotProcessor !== undefined) {
    const snapshotPropagator = new SnapshotPropagator(
      getConfigNumber(
        [
          'SPLUNK_SNAPSHOT_SELECTION_PROBABILITY',
          'SPLUNK_SNAPSHOT_SELECTION_RATE',
        ],
        DEFAULT_SNAPSHOT_SELECTION_PROBABILITY
      ),
      // Only originate/observe snapshot-volume baggage while the profiler is
      // actually collecting, not merely registered (it may be pre-registered
      // inactive for remote config and never enabled).
      isSnapshotProfilingActive
    );
    registerSnapshotPropagator(snapshotPropagator);

    propagator = new CompositePropagator({
      propagators: [propagator, snapshotPropagator],
    });
  }
  ownsPropagator = propagation.setGlobalPropagator(propagator);

  // OpenTelemetry would log an error diagnostic when attempting to overwrite a global.
  // Once profiling has set its context manager, we should not attempt to overwrite it.
  if (sdkProvider && !isProfilingContextManagerSet()) {
    tracingContextManagerEnabled = context.setGlobalContextManager(
      new AsyncLocalStorageContextManager()
    );
  }

  if (enableInstrumentations) {
    unregisterInstrumentations = registerInstrumentations({
      instrumentations: options.instrumentations,
      tracerProvider: sdkProvider,
      meterProvider,
    });
  }

  // register global provider
  if (sdkProvider && trace.setGlobalTracerProvider(sdkProvider)) {
    registeredProvider = trace.getTracerProvider();
  }

  return true;
}

export async function stopTracing() {
  // in reality unregistering is not reliable because of the function pointers
  // floating around everywhere in the user code already and will lead to
  // unexpected consequences should it be done more than once. We enable it
  // mostly for tests.
  unregisterInstrumentations?.();
  unregisterInstrumentations = null;
  unregisterSnapshotPropagator();

  const shutdownPromise = sdkProvider?.shutdown().catch((error) => {
    diag.warn('OpenTelemetry: error shutting down tracer provider', error);
  });
  sdkProvider = undefined;

  if (ownsPropagator) {
    propagation.disable();
    ownsPropagator = false;
  }
  if (tracingContextManagerEnabled) {
    context.disable();
    tracingContextManagerEnabled = false;
  }
  if (trace.getTracerProvider() === registeredProvider) {
    trace.disable();
  }
  registeredProvider = undefined;

  return shutdownPromise;
}
