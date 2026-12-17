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
  AggregationTemporality,
  type AggregationTemporalitySelector,
  type AggregationSelector,
  DataPointType,
  Histogram,
  MetricDescriptor,
  ScopeMetrics,
  PushMetricExporter,
  ResourceMetrics,
  InstrumentType,
} from '@opentelemetry/sdk-metrics';
import { ValueType } from '@opentelemetry/api';
import {
  ExportResult,
  ExportResultCode,
  hrTimeToTimeStamp,
} from '@opentelemetry/core';

function logDescriptor(descriptor: MetricDescriptor) {
  const valueType = descriptor.valueType === ValueType.INT ? 'INT' : 'DOUBLE';
  console.dir({ ...descriptor, valueType });
}

function logScopeMetrics(scopeMetrics: ScopeMetrics, index: number) {
  const { scope, metrics } = scopeMetrics;

  console.log(`ScopeMetrics #${index}`);
  console.log(
    `InstrumentationScope name=${scope.name} version=${
      scope.version || ''
    } schemaUrl=${scope.schemaUrl || ''}`
  );

  for (let i = 0; i < metrics.length; i++) {
    const { descriptor, dataPoints, dataPointType } = metrics[i];
    console.log(`Metric #${i}, descriptor:`);
    logDescriptor(descriptor);
    const dataPointTypeName =
      dataPointType === DataPointType.HISTOGRAM
        ? 'HistogramDataPoints'
        : 'NumberDataPoints';

    for (let j = 0; j < dataPoints.length; j++) {
      const dp = dataPoints[j];
      console.log(`${dataPointTypeName} #${j}`);
      console.log(`StartTimestamp ${hrTimeToTimeStamp(dp.startTime)}`);
      console.log(`Timestamp ${hrTimeToTimeStamp(dp.endTime)}`);
      console.log('Attributes {');

      for (const attributeName of Object.keys(dp.attributes)) {
        const attributeValue = dp.attributes[attributeName];
        console.log(` ${attributeName}: `, attributeValue);
      }

      console.log('}');

      if (
        dataPointType === DataPointType.SUM ||
        dataPointType === DataPointType.GAUGE
      ) {
        const value = dp.value as number;
        console.log(`Value: ${value.toFixed(6)}`);
      } else if (dataPointType === DataPointType.EXPONENTIAL_HISTOGRAM) {
        console.dir(dp.value);
      } else {
        const value = dp.value as Histogram;
        const { buckets } = value;
        const { boundaries, counts } = buckets;
        console.log(`Count: ${value.count}`);
        if (value.sum !== undefined) {
          console.log(`Sum: ${value.sum.toFixed(6)}`);
        }
        if (value.min !== undefined) {
          console.log(`Min: ${value.min.toFixed(6)}`);
        }
        if (value.max !== undefined) {
          console.log(`Max: ${value.max.toFixed(6)}`);
        }
        console.log('Bucket counts:');
        for (let boundIdx = -1; boundIdx < boundaries.length; boundIdx++) {
          const lb = boundaries[boundIdx] ?? -Infinity;
          const ub = boundaries[boundIdx + 1] ?? Infinity;
          const count = counts[boundIdx + 1];
          console.log(`  [${lb}, ${ub}) -> ${count}`);
        }
      }
    }
  }
}

export interface ConsoleMetricExporterOptions {
  temporalityPreference?: AggregationTemporality;
  temporalitySelector?: AggregationTemporalitySelector;
  aggregationSelector?: AggregationSelector;
}

export class ConsoleMetricExporter implements PushMetricExporter {
  private _temporalitySelector: AggregationTemporalitySelector;
  readonly selectAggregation?: AggregationSelector;

  constructor(options: ConsoleMetricExporterOptions = {}) {
    this._temporalitySelector =
      options.temporalitySelector ??
      (() =>
        options.temporalityPreference ?? AggregationTemporality.CUMULATIVE);
    this.selectAggregation = options.aggregationSelector;
  }

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void
  ) {
    console.log('Resource metrics:');
    console.dir(metrics.resource);

    for (let i = 0; i < metrics.scopeMetrics.length; i++) {
      logScopeMetrics(metrics.scopeMetrics[i], i);
    }

    resultCallback({
      code: ExportResultCode.SUCCESS,
    });
  }

  selectAggregationTemporality(
    instrumentType: InstrumentType
  ): AggregationTemporality {
    return this._temporalitySelector(instrumentType);
  }

  async forceFlush() {}

  async shutdown() {}
}
