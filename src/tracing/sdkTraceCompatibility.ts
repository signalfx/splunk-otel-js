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

import { getNumberFromEnv, merge } from '@opentelemetry/core';
import type {
  BatchSpanProcessorOptions,
  SpanExporter,
  TracerProviderOptions,
} from '@opentelemetry/sdk-trace';
import type { NodeTracerConfig } from './types';

export function toTracerProviderOptions(
  config: NodeTracerConfig
): TracerProviderOptions {
  const spanLimits = {
    ...config.spanLimits,
    attributeCountLimit:
      config.spanLimits?.attributeCountLimit ??
      config.generalLimits?.attributeCountLimit ??
      getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT') ??
      getNumberFromEnv('OTEL_ATTRIBUTE_COUNT_LIMIT') ??
      128,
    attributeValueLengthLimit:
      config.spanLimits?.attributeValueLengthLimit ??
      config.generalLimits?.attributeValueLengthLimit ??
      getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ??
      getNumberFromEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT') ??
      Infinity,
  };

  const merged = merge(
    {},
    {
      generalLimits: {
        attributeCountLimit:
          getNumberFromEnv('OTEL_ATTRIBUTE_COUNT_LIMIT') ?? 128,
        attributeValueLengthLimit:
          getNumberFromEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT') ?? Infinity,
      },
      spanLimits: {
        attributeCountLimit:
          getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT') ?? 128,
        attributeValueLengthLimit:
          getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ??
          Infinity,
        linkCountLimit: getNumberFromEnv('OTEL_SPAN_LINK_COUNT_LIMIT') ?? 128,
        eventCountLimit: getNumberFromEnv('OTEL_SPAN_EVENT_COUNT_LIMIT') ?? 128,
        attributePerEventCountLimit:
          getNumberFromEnv('OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT') ?? 128,
        attributePerLinkCountLimit:
          getNumberFromEnv('OTEL_LINK_ATTRIBUTE_COUNT_LIMIT') ?? 128,
      },
    },
    { ...config, spanLimits }
  );

  delete merged.generalLimits;
  return merged;
}

export type LegacyBatchSpanProcessorConfig = Omit<
  BatchSpanProcessorOptions,
  'exporter'
>;

export function toBatchSpanProcessorOptions(
  exporter: SpanExporter,
  config: LegacyBatchSpanProcessorConfig = {}
): BatchSpanProcessorOptions {
  const fallbacks: [
    keyof Pick<
      LegacyBatchSpanProcessorConfig,
      | 'maxExportBatchSize'
      | 'maxQueueSize'
      | 'scheduledDelayMillis'
      | 'exportTimeoutMillis'
    >,
    string,
  ][] = [
    ['maxExportBatchSize', 'OTEL_BSP_MAX_EXPORT_BATCH_SIZE'],
    ['maxQueueSize', 'OTEL_BSP_MAX_QUEUE_SIZE'],
    ['scheduledDelayMillis', 'OTEL_BSP_SCHEDULE_DELAY'],
    ['exportTimeoutMillis', 'OTEL_BSP_EXPORT_TIMEOUT'],
  ];
  for (const [option, envVar] of fallbacks) {
    if (config[option] === undefined) {
      const value = getNumberFromEnv(envVar);
      if (value !== undefined) {
        config[option] = value;
      }
    }
  }
  return { exporter, ...config };
}
