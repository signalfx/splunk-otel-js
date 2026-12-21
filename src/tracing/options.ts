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
import * as util from 'util';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ConsoleSpanExporter,
  ParentBasedSampler,
  RandomIdGenerator,
  type Sampler,
  SpanExporter,
  SpanProcessor,
  TraceIdRatioBasedSampler,
  type TracerProviderOptions,
} from '@opentelemetry/sdk-trace';
import { createRuleBasedSampler } from './RuleBasedSampler';
import { B3Propagator, B3InjectEncoding } from '@opentelemetry/propagator-b3';
import { AWSXRayPropagator } from '@opentelemetry/propagator-aws-xray';

import { getInstrumentations } from '../instrumentations';
import { recordEffectiveState } from '../opamp/effective-state';
import { OTLPTraceExporter as OTLPHttpTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { getDetectedResource } from '../resource';
import {
  defaultServiceName,
  findAttribute,
  getEnvArray,
  getEnvValueByPrecedence,
  getNonEmptyEnvVar,
  ensureResourcePath,
  resolveOtlpExporterUrl,
  getOtlpHttpProtocol,
} from '../utils';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { diag, TextMapPropagator } from '@opentelemetry/api';
import {
  CompositePropagator,
  getNumberFromEnv,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { SplunkBatchSpanProcessor } from './SplunkBatchSpanProcessor';
import { SplunkSimpleSpanProcessor } from './SplunkSimpleSpanProcessor';
import { Resource, resourceFromAttributes } from '@opentelemetry/resources';
import type {
  SpanExporterFactory,
  StartTracingOptions,
  TracingOptions,
} from './types';
import {
  configGetPropagators,
  configGetResource,
  configGetSampler,
  configGetUriParameterCapture,
  getBatchProcessorOptions,
  getConfigBoolean,
  getConfigLimit,
  getConfigTracerProvider,
  getNonEmptyConfigVar,
  hasDeclarativeConfig,
} from '../configuration';
import type { SpanExporterConfigModel as ConfigSpanExporter } from '@opentelemetry/sdk-config';
import { OTLPExporterBase } from '@opentelemetry/otlp-exporter-base';
import {
  configuredHttpExportDelegate,
  traceTransport,
} from '../configuration/otlp';
import {
  DEFAULT_ATTRIBUTE_VALUE_LENGTH_LIMIT,
  DEFAULT_COUNT_LIMIT,
  DEFAULT_SPAN_LINK_COUNT_LIMIT,
} from '../defaults';

function resolveSampler(configuredSampler?: Sampler): Sampler {
  if (configuredSampler !== undefined) {
    return configuredSampler;
  }

  if (hasDeclarativeConfig()) {
    return configGetSampler() ?? new AlwaysOnSampler();
  }

  const sampler = getNonEmptyEnvVar('OTEL_TRACES_SAMPLER');
  switch (sampler) {
    case undefined:
    case 'always_on':
      return new AlwaysOnSampler();
    case 'rules':
      return createRuleBasedSampler(
        getNonEmptyEnvVar('OTEL_TRACES_SAMPLER_ARG')
      );
    case 'always_off':
      return new AlwaysOffSampler();
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'parentbased_always_on':
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    case 'traceidratio':
      return new TraceIdRatioBasedSampler(getSamplerProbabilityFromEnv());
    case 'parentbased_traceidratio':
      return new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(getSamplerProbabilityFromEnv()),
      });
    default:
      diag.error(
        `OTEL_TRACES_SAMPLER value "${sampler}" invalid, defaulting to "parentbased_always_on".`
      );
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
}

function getSamplerProbabilityFromEnv(): number {
  const probability = getNumberFromEnv('OTEL_TRACES_SAMPLER_ARG');
  if (probability === undefined) {
    diag.error('OTEL_TRACES_SAMPLER_ARG is blank, defaulting to 1.');
    return 1;
  }
  if (probability < 0 || probability > 1) {
    diag.error(
      `OTEL_TRACES_SAMPLER_ARG=${probability} was given, but it is out of range ([0..1]), defaulting to 1.`
    );
    return 1;
  }
  return probability;
}

export function _setDefaultOptions(
  options: StartTracingOptions = {}
): TracingOptions {
  const accessToken =
    options.accessToken || getNonEmptyConfigVar('SPLUNK_ACCESS_TOKEN') || '';

  const realm = options.realm || getNonEmptyConfigVar('SPLUNK_REALM');

  if (realm) {
    if (!accessToken) {
      throw new Error(
        'Splunk realm is set, but access token is unset. To send traces to the Observability Cloud, both need to be set'
      );
    }
  }

  const envResource = getDetectedResource();

  const resourceFactory = options.resourceFactory || ((r: Resource) => r);
  let resource = resourceFactory(envResource.merge(configGetResource()));

  const serviceName = String(
    options.serviceName ||
      getNonEmptyConfigVar('OTEL_SERVICE_NAME') ||
      findAttribute(resource, ATTR_SERVICE_NAME) ||
      defaultServiceName()
  );

  resource = resource.merge(
    resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
    })
  );

  const extraTracerConfig = options.tracerConfig || {};
  const spanLimits = extraTracerConfig.spanLimits;

  const tracerConfig: TracerProviderOptions = {
    resource,
    ...extraTracerConfig,
    spanLimits: {
      attributeValueLengthLimit:
        spanLimits?.attributeValueLengthLimit ??
        getConfigLimit(
          [
            'OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT',
            'OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT',
          ],
          hasDeclarativeConfig()
            ? Infinity
            : DEFAULT_ATTRIBUTE_VALUE_LENGTH_LIMIT
        ),
      attributeCountLimit:
        spanLimits?.attributeCountLimit ??
        getConfigLimit(
          ['OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT', 'OTEL_ATTRIBUTE_COUNT_LIMIT'],
          DEFAULT_COUNT_LIMIT
        ),
      linkCountLimit:
        spanLimits?.linkCountLimit ??
        getConfigLimit(
          'OTEL_SPAN_LINK_COUNT_LIMIT',
          hasDeclarativeConfig()
            ? DEFAULT_COUNT_LIMIT
            : DEFAULT_SPAN_LINK_COUNT_LIMIT
        ),
      eventCountLimit:
        spanLimits?.eventCountLimit ??
        getConfigLimit('OTEL_SPAN_EVENT_COUNT_LIMIT', DEFAULT_COUNT_LIMIT),
      attributePerEventCountLimit:
        spanLimits?.attributePerEventCountLimit ??
        getConfigLimit('OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT', DEFAULT_COUNT_LIMIT),
      attributePerLinkCountLimit:
        spanLimits?.attributePerLinkCountLimit ??
        getConfigLimit('OTEL_LINK_ATTRIBUTE_COUNT_LIMIT', DEFAULT_COUNT_LIMIT),
    },
    sampler: resolveSampler(extraTracerConfig.sampler),
  };

  const idGenerator = getConfigTracerProvider()?.id_generator;
  if (idGenerator && !extraTracerConfig.idGenerator) {
    if (idGenerator.random === undefined)
      throw new Error(
        `Unsupported configured id_generator: ${Object.keys(idGenerator)[0]}`
      );
    tracerConfig.idGenerator = new RandomIdGenerator();
  }

  const databaseTraceContextPropagationEnabled =
    options.databaseTraceContextPropagationEnabled ||
    getConfigBoolean('SPLUNK_DB_TRACE_CONTEXT_PROPAGATION_ENABLED', false);
  const instrumentations =
    options.instrumentations ||
    getInstrumentations({ databaseTraceContextPropagationEnabled });

  if (instrumentations.length === 0) {
    diag.warn(
      'No instrumentations set to be loaded. Install an instrumentation package to enable auto-instrumentation.'
    );
  }

  return {
    realm,
    endpoint: options.endpoint,
    serviceName,
    accessToken,
    serverTimingEnabled:
      options.serverTimingEnabled ||
      getConfigBoolean('SPLUNK_TRACE_RESPONSE_HEADER_ENABLED', true),
    captureHttpRequestUriParams:
      options.captureHttpRequestUriParams || configGetUriParameterCapture(),
    instrumentations,
    tracerConfig,
    databaseTraceContextPropagationEnabled,
    spanExporterFactory:
      options.spanExporterFactory || defaultSpanExporterFactory(realm),
    spanProcessorFactory:
      options.spanProcessorFactory || defaultSpanProcessorFactory,
    propagatorFactory: options.propagatorFactory || defaultPropagatorFactory,
  };
}

const SUPPORTED_EXPORTER_TYPES = ['console', 'otlp', 'none'];

export type ExporterType = (typeof SUPPORTED_EXPORTER_TYPES)[number];

const SpanExporterMap: Record<ExporterType, SpanExporterFactory> = {
  console: consoleSpanExporterFactory,
  otlp: otlpSpanExporterFactory,
  none: () => [],
};

function containsSupportedRealmExporter(exporterTypes: string[]) {
  return exporterTypes.includes('otlp');
}

function areValidExporterTypes(types: string[]): boolean {
  for (const t of types) {
    if (!SUPPORTED_EXPORTER_TYPES.includes(t)) {
      return false;
    }
  }

  return true;
}

function getExporterTypes(realm: string | undefined): ExporterType[] {
  const traceExporters: string[] = getEnvArray('OTEL_TRACES_EXPORTER') || [
    'otlp',
  ];

  if (realm) {
    if (!containsSupportedRealmExporter(traceExporters)) {
      throw new Error(
        'Setting the Splunk realm with an explicit OTEL_TRACES_EXPORTER requires OTEL_TRACES_EXPORTER to be either otlp or be left undefined'
      );
    }
  }

  if (!areValidExporterTypes(traceExporters)) {
    throw new Error(
      `Invalid value for OTEL_TRACES_EXPORTER env variable: ${util.inspect(
        process.env.OTEL_TRACES_EXPORTER
      )}. Choose from ${util.inspect(SUPPORTED_EXPORTER_TYPES, {
        compact: true,
      })} or leave undefined.`
    );
  }

  return traceExporters;
}

export function defaultSpanExporterFactory(
  realm: string | undefined
): SpanExporterFactory {
  if (hasDeclarativeConfig()) {
    return () => [];
  }

  const exporterTypes = getExporterTypes(realm);
  return (options) => {
    const factories = exporterTypes.map((t) => SpanExporterMap[t]);
    return factories.flatMap((factory) => factory(options));
  };
}

export function otlpSpanExporterFactory(options: TracingOptions): SpanExporter {
  getOtlpHttpProtocol('TRACES');
  let endpoint = options.endpoint;

  if (options.realm !== undefined) {
    const envEndpoint = getEnvValueByPrecedence([
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      'OTEL_EXPORTER_OTLP_ENDPOINT',
    ]);

    if (endpoint === undefined && envEndpoint === undefined) {
      endpoint = `https://ingest.${options.realm}.observability.splunkcloud.com/v2/trace/otlp`;
    } else {
      diag.warn(
        'OTLP span exporter factory: Realm value ignored (full endpoint URL has been specified).'
      );
    }
  }

  // Record the final traces endpoint the exporter will actually use (including
  // any signal path the SDK appends and the OTEL_EXPORTER_OTLP_* env vars it
  // reads internally) for OpAMP effective-config reporting.
  recordEffectiveState({
    tracesEndpoint: resolveOtlpExporterUrl({
      endpoint,
      signalEndpointKey: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      resourcePath: '/v1/traces',
    }),
  });

  const headers = options.accessToken
    ? {
        'X-SF-TOKEN': options.accessToken,
      }
    : undefined;
  const url = ensureResourcePath(endpoint, '/v1/traces');
  return new OTLPHttpTraceExporter({
    url,
    headers,
  });
}

export function consoleSpanExporterFactory(): SpanExporter {
  return new ConsoleSpanExporter();
}

function toSpanExporter(configExporter: ConfigSpanExporter): SpanExporter {
  if (configExporter.console !== undefined) return new ConsoleSpanExporter();
  if (configExporter.otlp_http !== undefined) {
    return new OTLPExporterBase(
      configuredHttpExportDelegate(configExporter.otlp_http, traceTransport)
    );
  }
  throw new Error(
    `Unsupported configured span exporter: ${Object.keys(configExporter)[0]}. Use otlp_http or console.`
  );
}

export function defaultSpanProcessorFactory(
  options: TracingOptions
): SpanProcessor[] {
  const configTracerProvider = getConfigTracerProvider();
  if (configTracerProvider === undefined) {
    const spanExporters = options.spanExporterFactory(options);
    const exporters = Array.isArray(spanExporters)
      ? spanExporters
      : [spanExporters];
    const batchOptions = getBatchProcessorOptions('OTEL_BSP');
    return exporters.map(
      (exporter) => new SplunkBatchSpanProcessor({ exporter, ...batchOptions })
    );
  }

  const processors: SpanProcessor[] = [];

  for (const processor of configTracerProvider.processors) {
    if (processor.batch !== undefined) {
      const batch = processor.batch;
      const configExporter = batch.exporter;

      const exporter = toSpanExporter(configExporter);

      processors.push(
        new SplunkBatchSpanProcessor({
          exporter,
          ...getBatchProcessorOptions('OTEL_BSP', batch),
        })
      );
    } else if (processor.simple !== undefined) {
      const exporter = toSpanExporter(processor.simple?.exporter);

      processors.push(new SplunkSimpleSpanProcessor({ exporter }));
    } else {
      throw new Error(
        `Unsupported configured span processor: ${Object.keys(processor)[0]}`
      );
    }
  }

  return processors;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function defaultPropagatorFactory(
  _options: TracingOptions
): TextMapPropagator {
  let propagatorKeys: string[] = [];

  const configPropagators = configGetPropagators();

  if (configPropagators === undefined) {
    propagatorKeys = getEnvArray('OTEL_PROPAGATORS') || [
      'tracecontext',
      'baggage',
    ];
  } else {
    propagatorKeys = configPropagators;
  }

  const propagators = [];
  for (const propagator of propagatorKeys) {
    switch (propagator) {
      case 'baggage':
        propagators.push(new W3CBaggagePropagator());
        break;
      case 'tracecontext':
        propagators.push(new W3CTraceContextPropagator());
        break;
      case 'b3multi':
        propagators.push(
          new B3Propagator({ injectEncoding: B3InjectEncoding.MULTI_HEADER })
        );
        break;
      case 'b3':
        propagators.push(new B3Propagator());
        break;
      case 'xray':
        propagators.push(new AWSXRayPropagator());
        break;
      case 'none':
        break;
      default:
        if (hasDeclarativeConfig())
          throw new Error(`Unsupported configured propagator: ${propagator}`);
        break;
    }
  }
  return new CompositePropagator({
    propagators,
  });
}
