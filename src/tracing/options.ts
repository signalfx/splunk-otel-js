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
  type BatchSpanProcessorOptions,
  ConsoleSpanExporter,
  ParentBasedSampler,
  type Sampler,
  SimpleSpanProcessor,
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
import type * as OtlpGrpc from '@opentelemetry/exporter-trace-otlp-grpc';
import type * as grpc from '@grpc/grpc-js';
import { getDetectedResource } from '../resource';
import {
  defaultServiceName,
  findAttribute,
  getEnvArray,
  getEnvValueByPrecedence,
  getNonEmptyEnvVar,
  ensureResourcePath,
  readFileContent,
  resolveOtlpExporterUrl,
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
  getConfigBoolean,
  getConfigNumber,
  getConfigTracerProvider,
  getNonEmptyConfigVar,
  hasDeclarativeConfig,
} from '../configuration';
import type { SpanExporter as ConfigSpanExporter } from '../configuration/schema';
import { toCompression } from '../configuration/convert';
import {
  DEFAULT_ATTRIBUTE_VALUE_LENGTH_LIMIT,
  DEFAULT_COUNT_LIMIT,
  DEFAULT_SPAN_LINK_COUNT_LIMIT,
} from '../defaults';

function resolveSampler(configuredSampler?: Sampler): Sampler {
  if (configuredSampler !== undefined) {
    return configuredSampler;
  }

  const fileSampler = configGetSampler();
  if (fileSampler !== undefined) {
    return fileSampler;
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
        getConfigNumber(
          [
            'OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT',
            'OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT',
          ],
          DEFAULT_ATTRIBUTE_VALUE_LENGTH_LIMIT
        ),
      attributeCountLimit:
        spanLimits?.attributeCountLimit ??
        getConfigNumber(
          ['OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT', 'OTEL_ATTRIBUTE_COUNT_LIMIT'],
          DEFAULT_COUNT_LIMIT
        ),
      linkCountLimit:
        spanLimits?.linkCountLimit ??
        getConfigNumber(
          'OTEL_SPAN_LINK_COUNT_LIMIT',
          DEFAULT_SPAN_LINK_COUNT_LIMIT
        ),
      eventCountLimit:
        spanLimits?.eventCountLimit ??
        getConfigNumber('OTEL_SPAN_EVENT_COUNT_LIMIT', DEFAULT_COUNT_LIMIT),
      attributePerEventCountLimit:
        spanLimits?.attributePerEventCountLimit ??
        getConfigNumber(
          'OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT',
          DEFAULT_COUNT_LIMIT
        ),
      attributePerLinkCountLimit:
        spanLimits?.attributePerLinkCountLimit ??
        getConfigNumber('OTEL_LINK_ATTRIBUTE_COUNT_LIMIT', DEFAULT_COUNT_LIMIT),
    },
    sampler: resolveSampler(extraTracerConfig.sampler),
  };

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
  let protocol = getEnvValueByPrecedence([
    'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
    'OTEL_EXPORTER_OTLP_PROTOCOL',
  ]);

  let endpoint = options.endpoint;

  const accessToken = options.accessToken;

  if (options.realm !== undefined) {
    if (protocol !== undefined && protocol !== 'http/protobuf') {
      diag.warn(
        `OTLP span exporter factory: defaulting protocol to 'http/protobuf' instead of ${protocol} due to realm being defined.`
      );
    }

    const envEndpoint = getEnvValueByPrecedence([
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      'OTEL_EXPORTER_OTLP_ENDPOINT',
    ]);

    if (endpoint === undefined && envEndpoint === undefined) {
      endpoint = `https://ingest.${options.realm}.observability.splunkcloud.com/v2/trace/otlp`;
      protocol = 'http/protobuf';
    } else {
      diag.warn(
        'OTLP span exporter factory: Realm value ignored (full endpoint URL has been specified).'
      );
    }
  }

  protocol = protocol ?? 'http/protobuf';

  // Record the final traces endpoint the exporter will actually use (including
  // any signal path the SDK appends and the OTEL_EXPORTER_OTLP_* env vars it
  // reads internally) for OpAMP effective-config reporting.
  recordEffectiveState({
    tracesEndpoint: resolveOtlpExporterUrl({
      endpoint,
      protocol,
      signalEndpointKey: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      resourcePath: '/v1/traces',
    }),
  });

  switch (protocol) {
    case 'grpc': {
      const grpcModule: typeof grpc = require('@grpc/grpc-js');
      const otlpGrpc: typeof OtlpGrpc = require('@opentelemetry/exporter-trace-otlp-grpc');
      const metadata = new grpcModule.Metadata();
      if (accessToken) {
        // for forward compatibility, is not currently supported
        metadata.set('X-SF-TOKEN', accessToken);
      }
      return new otlpGrpc.OTLPTraceExporter({
        url: endpoint,
        metadata,
      });
    }
    case 'http/protobuf': {
      const headers = accessToken
        ? {
            'X-SF-TOKEN': accessToken,
          }
        : undefined;
      const url = ensureResourcePath(endpoint, '/v1/traces');
      return new OTLPHttpTraceExporter({
        url,
        headers,
      });
    }
    default:
      throw new Error(
        `Expected OTLP protocol to be either grpc or http/protobuf, got ${protocol}.`
      );
  }
}

export function consoleSpanExporterFactory(): SpanExporter {
  return new ConsoleSpanExporter();
}

function toSpanExporter(
  configExporter: ConfigSpanExporter
): SpanExporter | undefined {
  if (configExporter.otlp_http !== undefined) {
    const otlpHttp = configExporter.otlp_http;
    const configHeaders = otlpHttp.headers || [];
    const headers: Record<string, string> = {};

    for (const header of configHeaders) {
      if (header.value !== null) {
        headers[header.name] = header.value;
      }
    }

    const url = ensureResourcePath(otlpHttp.endpoint, '/v1/traces');
    return new OTLPHttpTraceExporter({
      url,
      headers,
      timeoutMillis: otlpHttp.timeout ?? undefined,
      compression: toCompression(otlpHttp.compression),
      httpAgentOptions: {
        ca: readFileContent(otlpHttp.tls?.ca_file),
        cert: readFileContent(otlpHttp.tls?.cert_file),
        key: readFileContent(otlpHttp.tls?.key_file),
      },
    });
  } else if (configExporter.otlp_grpc !== undefined) {
    const cfgGrpc = configExporter.otlp_grpc;
    const GrpcModule: typeof grpc = require('@grpc/grpc-js');
    const otlpGrpc: typeof OtlpGrpc = require('@opentelemetry/exporter-trace-otlp-grpc');

    const metadata = new GrpcModule.Metadata();

    for (const header of cfgGrpc.headers || []) {
      if (header.value !== null) {
        metadata.set(header.name, header.value);
      }
    }

    const credentials =
      cfgGrpc.tls === undefined
        ? undefined
        : GrpcModule.credentials.createSsl(
            readFileContent(cfgGrpc.tls?.cert_file),
            readFileContent(cfgGrpc.tls?.key_file),
            readFileContent(cfgGrpc.tls?.ca_file)
          );

    return new otlpGrpc.OTLPTraceExporter({
      url: cfgGrpc.endpoint ?? undefined,
      metadata,
      timeoutMillis: cfgGrpc.timeout ?? undefined,
      compression: toCompression(cfgGrpc.compression),
      credentials,
    });
  } else if (configExporter.console !== undefined) {
    return new ConsoleSpanExporter();
  } else if (configExporter['otlp_file/development'] !== undefined) {
    diag.warn('span exporter "otlp_file/development" is not supported');
  } else if (configExporter.zipkin !== undefined) {
    diag.warn('span exporter "zipkin" is not supported');
  }

  return undefined;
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
    const useEnvironment = !hasDeclarativeConfig();

    return exporters.map((exporter) => {
      const batchOptions: BatchSpanProcessorOptions = useEnvironment
        ? {
            exporter,
            maxExportBatchSize: getNumberFromEnv(
              'OTEL_BSP_MAX_EXPORT_BATCH_SIZE'
            ),
            maxQueueSize: getNumberFromEnv('OTEL_BSP_MAX_QUEUE_SIZE'),
            scheduledDelayMillis: getNumberFromEnv('OTEL_BSP_SCHEDULE_DELAY'),
            exportTimeoutMillis: getNumberFromEnv('OTEL_BSP_EXPORT_TIMEOUT'),
          }
        : { exporter };
      return new SplunkBatchSpanProcessor(batchOptions);
    });
  }

  const processors: SpanProcessor[] = [];

  for (const processor of configTracerProvider.processors) {
    if (processor.batch !== undefined) {
      const batch = processor.batch;
      const configExporter = batch.exporter;

      const exporter = toSpanExporter(configExporter);

      if (exporter !== undefined) {
        processors.push(
          new SplunkBatchSpanProcessor({
            exporter,
            maxExportBatchSize: batch.max_export_batch_size ?? undefined,
            scheduledDelayMillis: batch.schedule_delay ?? undefined,
            exportTimeoutMillis: batch.export_timeout ?? undefined,
            maxQueueSize: batch.max_queue_size ?? undefined,
          })
        );
      }
    } else if (processor.simple !== undefined) {
      const exporter = toSpanExporter(processor.simple?.exporter);

      if (exporter !== undefined) {
        processors.push(new SimpleSpanProcessor({ exporter }));
      }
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
      default:
        break;
    }
  }
  return new CompositePropagator({
    propagators,
  });
}
