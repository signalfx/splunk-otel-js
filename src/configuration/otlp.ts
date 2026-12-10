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
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import type { ResourceMetrics } from '@opentelemetry/sdk-metrics';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { diag } from '@opentelemetry/api';
import {
  mergeHeadersConfig,
  type OtlpHttpExporterConfigModel as OtlpHttpExporter,
} from '@opentelemetry/sdk-config';
import {
  CompressionAlgorithm,
  getSharedConfigurationDefaults,
} from '@opentelemetry/otlp-exporter-base';
import {
  createOtlpHttpExportDelegate,
  httpAgentFactoryFromOptions,
} from '@opentelemetry/otlp-exporter-base/node-http';
import {
  type ISerializer,
  type IExporterMetricsHelper,
  type IExportTraceServiceResponse,
  type IExportMetricsServiceResponse,
  type IExportLogsServiceResponse,
  ProtobufTraceSerializer,
  JsonTraceSerializer,
  TraceExporterMetricsHelper,
  ProtobufMetricsSerializer,
  JsonMetricsSerializer,
  MetricsExporterMetricsHelper,
  ProtobufLogsSerializer,
  JsonLogsSerializer,
  LogsExporterMetricsHelper,
} from '@opentelemetry/otlp-transformer';
import { configuredOtlpEndpoint, type SignalName } from './convert';

export const traceTransport: SignalTransport<
  ReadableSpan[],
  IExportTraceServiceResponse
> = {
  signal: 'traces',
  component: 'span',
  protobuf: ProtobufTraceSerializer,
  json: JsonTraceSerializer,
  metrics: TraceExporterMetricsHelper,
};
export const metricTransport: SignalTransport<
  ResourceMetrics,
  IExportMetricsServiceResponse
> = {
  signal: 'metrics',
  component: 'metric',
  protobuf: ProtobufMetricsSerializer,
  json: JsonMetricsSerializer,
  metrics: MetricsExporterMetricsHelper,
};
export const logTransport: SignalTransport<
  ReadableLogRecord[],
  IExportLogsServiceResponse
> = {
  signal: 'logs',
  component: 'log',
  protobuf: ProtobufLogsSerializer,
  json: JsonLogsSerializer,
  metrics: LogsExporterMetricsHelper,
};

interface SignalTransport<Request, Response> {
  signal: SignalName;
  component: string;
  protobuf: ISerializer<Request, Response>;
  json: ISerializer<Request, Response>;
  metrics: IExporterMetricsHelper<Request>;
}

function readTlsFile(path?: string | null) {
  if (path == null) return undefined;
  if (!isAbsolute(path))
    throw new Error(`Expected an absolute TLS file path: ${path}`);
  return readFileSync(path);
}

// The convenience exporter constructors merge in ambient OTLP settings,
// including headers. File configuration supplies the complete transport config.
export function configuredHttpExportDelegate<Request, Response>(
  httpExporter: OtlpHttpExporter,
  transport: SignalTransport<Request, Response>
) {
  const config = httpExporter ?? {};
  const endpoint = configuredOtlpEndpoint(transport.signal, config.endpoint);
  const headers = mergeHeadersConfig(config.headers, config.headers_list) ?? {};
  const tls = config.tls;
  if (Boolean(tls?.key_file) !== Boolean(tls?.cert_file)) {
    throw new Error(
      'OTLP TLS client authentication requires both cert_file and key_file'
    );
  }
  const ca = readTlsFile(tls?.ca_file);
  const key = readTlsFile(tls?.key_file);
  const cert = readTlsFile(tls?.cert_file);
  if (
    config.compression != null &&
    !['gzip', 'none'].includes(config.compression)
  ) {
    throw new Error(`Unsupported OTLP compression: ${config.compression}`);
  }
  const defaults = getSharedConfigurationDefaults();
  const options = {
    ...defaults,
    compression:
      config.compression === 'gzip'
        ? CompressionAlgorithm.GZIP
        : CompressionAlgorithm.NONE,
    timeoutMillis: config.timeout ?? defaults.timeoutMillis,
  };
  if (options.timeoutMillis === 0)
    throw new Error(
      'The Node OTLP exporter does not support an unlimited timeout'
    );
  if (config.max_request_size != null || config.max_response_size != null) {
    diag.warn(
      'The Node OTLP exporter does not support max_request_size or max_response_size'
    );
  }
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`Invalid OTLP HTTP endpoint: ${endpoint}`);
  const json = config.encoding === 'json';
  const {
    validateHeaderName,
    validateHeaderValue,
  }: typeof import('node:http') = require('node:http');
  const httpHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    if (name.toLowerCase() !== 'content-type')
      httpHeaders[name.toLowerCase()] = value;
  }
  httpHeaders['Content-Type'] = json
    ? 'application/json'
    : 'application/x-protobuf';
  return createOtlpHttpExportDelegate(
    {
      ...options,
      url: url.href,
      headers: async () => httpHeaders,
      agentFactory: httpAgentFactoryFromOptions({ ca, cert, key }),
    },
    json ? transport.json : transport.protobuf,
    `otlp_http_${transport.component}_exporter`,
    transport.metrics,
    undefined
  );
}
