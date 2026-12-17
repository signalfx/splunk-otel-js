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
import { logs, SeverityNumber } from '@opentelemetry/api';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as ProtobufLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPExporterBase } from '@opentelemetry/otlp-exporter-base';
import { Resource, resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import {
  LoggerProvider,
  BatchLogRecordProcessor,
  LogRecordProcessor,
  ConsoleLogRecordExporter,
  SimpleLogRecordProcessor,
  type LoggerConfigurator,
} from '@opentelemetry/sdk-logs';

import {
  getEnvArray,
  defaultServiceName,
  ensureResourcePath,
  findAttribute,
  resolveOtlpExporterUrl,
  getOtlpHttpProtocol,
} from '../utils';
import {
  configGetResource,
  getBatchProcessorOptions,
  getConfigLogger,
  getConfigLimit,
  getNonEmptyConfigVar,
  hasDeclarativeConfig,
} from '../configuration';
import { getDetectedResource } from '../resource';
import {
  DEFAULT_ATTRIBUTE_VALUE_LENGTH_LIMIT,
  DEFAULT_COUNT_LIMIT,
} from '../defaults';
import { recordEffectiveState } from '../opamp/effective-state';
import type { LoggingOptions, StartLoggingOptions } from './types';
import type {
  ExperimentalLoggerConfigConfigModel as ExperimentalLoggerConfig,
  LogRecordExporterConfigModel as ConfigLogRecordExporter,
} from '@opentelemetry/sdk-config';
import {
  configuredHttpExportDelegate,
  logTransport,
} from '../configuration/otlp';
import { wildcardPattern } from '../configuration/convert';
import type { LogRecordExporter as SdkLogRecordExporter } from '@opentelemetry/sdk-logs';

export type { LoggingOptions, StartLoggingOptions };

function configuredLoggers(): LoggerConfigurator | undefined {
  const config = getConfigLogger()?.['logger_configurator/development'];
  if (!config) return undefined;
  const rules = config.loggers?.map((rule) => ({
    pattern: wildcardPattern(rule.name),
    settings: rule.config,
  }));
  return ({ name }) => {
    const settings: ExperimentalLoggerConfig =
      rules?.find((rule) => rule.pattern.test(name))?.settings ??
      config.default_config ??
      {};
    return {
      enabled: settings.enabled ?? true,
      minimumSeverity: settings.minimum_severity
        ? SeverityNumber[
            settings.minimum_severity.toUpperCase() as keyof typeof SeverityNumber
          ]
        : SeverityNumber.UNSPECIFIED,
      traceBased: settings.trace_based ?? false,
    };
  };
}

export function startLogging(options: LoggingOptions) {
  let processors = options.logRecordProcessorFactory(options);

  if (!Array.isArray(processors)) {
    processors = [processors];
  }

  const loggerProvider = new LoggerProvider({
    resource: options.resource,
    processors,
    loggerConfigurator: configuredLoggers(),
    logRecordLimits: {
      attributeCountLimit: getConfigLimit(
        ['OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT', 'OTEL_ATTRIBUTE_COUNT_LIMIT'],
        DEFAULT_COUNT_LIMIT
      ),
      attributeValueLengthLimit: getConfigLimit(
        [
          'OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT',
          'OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT',
        ],
        hasDeclarativeConfig() ? Infinity : DEFAULT_ATTRIBUTE_VALUE_LENGTH_LIMIT
      ),
    },
  });

  logs.setGlobalLoggerProvider(loggerProvider);

  return {
    stop: () => {
      if (logs.getLoggerProvider() === loggerProvider) {
        logs.disable();
      }
      return loggerProvider.shutdown();
    },
  };
}

export function _setDefaultOptions(
  options: StartLoggingOptions = {}
): LoggingOptions {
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

  options.logRecordProcessorFactory =
    options.logRecordProcessorFactory || defaultLogRecordProcessorFactory;

  return {
    serviceName,
    endpoint: options.endpoint, // will use default collector url if not set
    logRecordProcessorFactory: options.logRecordProcessorFactory,
    resource,
  };
}

const SUPPORTED_EXPORTER_TYPES = ['console', 'otlp', 'none'];

function areValidExporterTypes(types: string[]): boolean {
  return types.every((t) => SUPPORTED_EXPORTER_TYPES.includes(t));
}

function createExporters(options: LoggingOptions) {
  const logExporters: string[] = getEnvArray('OTEL_LOGS_EXPORTER') || ['otlp'];

  if (!areValidExporterTypes(logExporters)) {
    throw new Error(
      `Invalid value for OTEL_LOGS_EXPORTER env variable: ${util.inspect(
        logExporters
      )}. Choose from ${util.inspect(SUPPORTED_EXPORTER_TYPES, {
        compact: true,
      })} or leave undefined.`
    );
  }

  return logExporters.flatMap((type) => {
    switch (type) {
      case 'otlp': {
        const Exporter =
          getOtlpHttpProtocol('LOGS') === 'http/json'
            ? JsonLogExporter
            : ProtobufLogExporter;
        const url = ensureResourcePath(options.endpoint, '/v1/logs');
        // Record the final logs endpoint the exporter will actually use
        // (including the OTEL_EXPORTER_OTLP_* env vars the SDK reads
        // internally) for OpAMP effective-config reporting. Logs always use
        // the OTLP/HTTP exporter.
        recordEffectiveState({
          logsEndpoint: resolveOtlpExporterUrl({
            endpoint: options.endpoint,
            signalEndpointKey: 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
            resourcePath: '/v1/logs',
          }),
        });
        return new Exporter({ url });
      }
      case 'console':
        return new ConsoleLogRecordExporter();
      default:
        return [];
    }
  });
}

function toExporter(
  configExporter: ConfigLogRecordExporter
): SdkLogRecordExporter {
  if (configExporter.console !== undefined)
    return new ConsoleLogRecordExporter();
  if (configExporter.otlp_http !== undefined) {
    return new OTLPExporterBase(
      configuredHttpExportDelegate(configExporter.otlp_http, logTransport)
    );
  }
  throw new Error(
    `Unsupported configured log exporter: ${Object.keys(configExporter)[0]}. Use otlp_http or console.`
  );
}

export function defaultLogRecordProcessorFactory(
  options: LoggingOptions
): LogRecordProcessor[] {
  const loggerFromConfig = getConfigLogger();

  if (loggerFromConfig === undefined) {
    if (hasDeclarativeConfig()) return [];
    const exporters = createExporters(options);
    const batchOptions = getBatchProcessorOptions('OTEL_BLRP');
    return exporters.map(
      (exporter) => new BatchLogRecordProcessor({ exporter, ...batchOptions })
    );
  }

  const processors: LogRecordProcessor[] = [];

  for (const configProcessor of loggerFromConfig.processors) {
    if (configProcessor.batch !== undefined) {
      const batch = configProcessor.batch;
      processors.push(
        new BatchLogRecordProcessor({
          exporter: toExporter(batch.exporter),
          ...getBatchProcessorOptions('OTEL_BLRP', batch),
        })
      );
    } else if (configProcessor.simple !== undefined) {
      const simple = configProcessor.simple;
      processors.push(
        new SimpleLogRecordProcessor({
          exporter: toExporter(simple.exporter),
        })
      );
    } else {
      throw new Error(
        `Unsupported configured log processor: ${Object.keys(configProcessor)[0]}`
      );
    }
  }

  return processors;
}
