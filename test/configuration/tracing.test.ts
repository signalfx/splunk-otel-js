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
import { _setDefaultOptions } from '../../src/profiling';
import { parseOptionsAndConfigureInstrumentations } from '../../src/instrumentations';
import {
  configGetSampler,
  resetConfiguration,
  setGlobalConfiguration,
} from '../../src/configuration';
import { strict as assert } from 'assert';
import { beforeEach, describe, it } from 'node:test';
import { loadAndSetExampleConfig, parseConfigYaml } from './utils';
import { startTracing } from '../../src/tracing';
import * as otel from '@opentelemetry/api';
import { OTLPExporterBase } from '@opentelemetry/otlp-exporter-base';
import { SplunkBatchSpanProcessor } from '../../src/tracing/SplunkBatchSpanProcessor';
import { SplunkSimpleSpanProcessor } from '../../src/tracing/SplunkSimpleSpanProcessor';
import {
  type Sampler,
  type SpanExporter,
  SamplingDecision,
  RandomIdGenerator,
  AlwaysOffSampler,
  AlwaysOnSampler,
  ConsoleSpanExporter,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { B3Propagator } from '@opentelemetry/propagator-b3';
import { AWSXRayPropagator } from '@opentelemetry/propagator-aws-xray';
import { getTracerSampler } from '../tracing/common';
import { getSdkTracerProvider, getSpanProcessors } from '../utils';

function getHttpExporterParameters(exporter: SpanExporter) {
  assert.ok(exporter instanceof OTLPExporterBase);
  const delegate = exporter['_delegate'];
  // The SDK does not expose the HTTP transport configuration on its exporter.
  const httpDelegate = delegate as typeof delegate & {
    _transport: {
      _transport: {
        _parameters: {
          timeoutMillis: number;
          url: string;
          compression: string;
          headers(): Promise<Record<string, string>>;
        };
      };
    };
  };
  return httpDelegate._transport._transport._parameters;
}

describe('tracing via config file', () => {
  beforeEach(() => {
    loadAndSetExampleConfig();
  });

  it('composes always_record with a nested sampler and configures the ID generator', (t) => {
    t.after(resetConfiguration);
    const decision = (sampler: Sampler) =>
      sampler.shouldSample(
        otel.ROOT_CONTEXT,
        'a'.repeat(32),
        'operation',
        otel.SpanKind.CLIENT,
        {},
        []
      ).decision;
    setGlobalConfiguration(
      parseConfigYaml(`
file_format: "1.2"
tracer_provider:
  processors: [{simple: {exporter: {console: null}}}]
  id_generator: {random: null}
  sampler:
    always_record:
      root:
        parent_based:
          root: {always_off: null}
`)
    );
    assert.equal(decision(configGetSampler()!), SamplingDecision.RECORD);
    assert.ok(
      parseOptionsAndConfigureInstrumentations().tracingOptions.tracerConfig
        .idGenerator instanceof RandomIdGenerator
    );
  });

  it('applies composite sampling rules in order to span kinds, parents and array attributes', () => {
    setGlobalConfiguration(
      parseConfigYaml(`file_format: "1.2"
tracer_provider:
  processors: [{simple: {exporter: {console: null}}}]
  sampler:
    composite/development:
      parent_threshold:
        root:
          rule_based:
            rules:
              - attribute_values: {key: retry, values: ["2"]}
                attribute_patterns: {key: path, included: ["/a.?"], excluded: ["/a.z"]}
                span_kinds: [server]
                parent: [none]
                sampler: {probability: {ratio: 1}}
              - sampler: {always_off: null}
`)
    );
    const sampler = configGetSampler()!;
    const decide = (path: string, kind = otel.SpanKind.SERVER) =>
      sampler.shouldSample(
        otel.ROOT_CONTEXT,
        'a'.repeat(32),
        'request',
        kind,
        { retry: [1, 2], path },
        []
      ).decision;
    assert.equal(decide('/a.x'), SamplingDecision.RECORD_AND_SAMPLED);
    assert.equal(decide('/a.z'), SamplingDecision.NOT_RECORD);
    assert.equal(decide('/axx'), SamplingDecision.NOT_RECORD);
    assert.equal(
      decide('/a.x', otel.SpanKind.CLIENT),
      SamplingDecision.NOT_RECORD
    );
  });

  it('sets up tracing options', () => {
    const { tracingOptions } = parseOptionsAndConfigureInstrumentations({
      tracing: { tracerConfig: { spanLimits: { eventCountLimit: 7 } } },
    });

    assert.deepStrictEqual(
      tracingOptions.tracerConfig?.resource?.attributes['string_key'],
      'test_value'
    );
    assert.deepStrictEqual(tracingOptions.serviceName, 'test_service');
    assert.deepStrictEqual(tracingOptions.serverTimingEnabled, false);
    assert.deepStrictEqual(tracingOptions.captureHttpRequestUriParams, [
      'userId',
    ]);

    const tracerConfig = tracingOptions.tracerConfig;

    assert.deepStrictEqual(tracerConfig.spanLimits, {
      attributeValueLengthLimit: 2500,
      attributeCountLimit: 150,
      eventCountLimit: 7,
      linkCountLimit: 152,
      attributePerEventCountLimit: 153,
      attributePerLinkCountLimit: 154,
    });

    const propagator = tracingOptions.propagatorFactory(tracingOptions);
    assert.ok(propagator instanceof CompositePropagator);
    const propagators = propagator['_propagators'];

    assert.deepStrictEqual(propagators.length, 5);

    assert.ok(propagators[0] instanceof W3CTraceContextPropagator);
    assert.ok(propagators[1] instanceof W3CBaggagePropagator);
    assert.ok(propagators[2] instanceof B3Propagator);
    assert.ok(propagators[3] instanceof B3Propagator);
    assert.ok(propagators[4] instanceof AWSXRayPropagator);

    assert.deepStrictEqual(propagators[2]['_fields'], ['b3']);
    assert.deepStrictEqual(propagators[3]['_fields'], [
      'x-b3-traceid',
      'x-b3-spanid',
      'x-b3-flags',
      'x-b3-sampled',
      'x-b3-parentspanid',
    ]);
  });

  it('sets up the tracing pipeline without using batching environment variables', async (t) => {
    const batchingEnvironment = {
      OTEL_BSP_MAX_QUEUE_SIZE: '4096',
      OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '64',
      OTEL_BSP_SCHEDULE_DELAY: '6000',
      OTEL_BSP_EXPORT_TIMEOUT: '10000',
    };
    const previousEnvironment = Object.keys(batchingEnvironment).map(
      (key) => [key, process.env[key]] as const
    );
    Object.assign(process.env, batchingEnvironment);
    t.after(() => {
      for (const [key, value] of previousEnvironment) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });

    const { tracingOptions } = parseOptionsAndConfigureInstrumentations();

    startTracing(tracingOptions);

    const provider = otel.trace.getTracerProvider();
    const providerConfig = getSdkTracerProvider(provider)['_tracerOptions'];

    assert.deepStrictEqual(providerConfig['spanLimits'], {
      attributeValueLengthLimit: 2500,
      attributeCountLimit: 150,
      eventCountLimit: 151,
      linkCountLimit: 152,
      attributePerEventCountLimit: 153,
      attributePerLinkCountLimit: 154,
    });

    const spanProcessors = getSpanProcessors(provider);

    assert.deepStrictEqual(spanProcessors.length, 3);

    const [p1, p2, p3] = spanProcessors;

    {
      assert.ok(p1 instanceof SplunkBatchSpanProcessor);
      assert.deepStrictEqual(p1['_maxExportBatchSize'], 215);
      assert.deepStrictEqual(p1['_maxQueueSize'], 3000);
      assert.deepStrictEqual(p1['_scheduledDelayMillis'], 4000);
      assert.deepStrictEqual(p1['_exportTimeoutMillis'], 32000);

      const exporterParams = getHttpExporterParameters(p1['_exporter']);

      assert.deepStrictEqual(exporterParams['timeoutMillis'], 11000);
      assert.deepStrictEqual(exporterParams['compression'], 'gzip');
      assert.deepStrictEqual(await exporterParams.headers(), {
        'api-key': '1234',
        'Content-Type': 'application/x-protobuf',
      });
      assert.deepStrictEqual(
        exporterParams['url'],
        'http://localhost:4318/v1/traces'
      );
    }

    {
      assert.ok(p2 instanceof SplunkBatchSpanProcessor);
      assert.deepStrictEqual(p2['_maxExportBatchSize'], 512);
      assert.deepStrictEqual(p2['_maxQueueSize'], 2048);
      assert.deepStrictEqual(p2['_scheduledDelayMillis'], 5000);
      assert.deepStrictEqual(p2['_exportTimeoutMillis'], 30000);

      const transport = getHttpExporterParameters(p2['_exporter']);
      assert.deepStrictEqual(transport.timeoutMillis, 12000);
      assert.deepStrictEqual(transport.url, 'http://localhost:4320/v1/traces');
      assert.deepStrictEqual(transport.compression, 'gzip');
      assert.deepStrictEqual(await transport.headers(), {
        'api-key': '1234',
        'Content-Type': 'application/json',
      });
    }

    {
      assert.ok(p3 instanceof SplunkSimpleSpanProcessor);
      const exporter = p3['_exporter'];
      assert.ok(exporter instanceof ConsoleSpanExporter);
    }

    const tracer = otel.trace.getTracer('test-tracer');

    const sampler = getTracerSampler(tracer);
    assert.ok(sampler instanceof ParentBasedSampler);

    assert.ok(sampler['_root'] instanceof TraceIdRatioBasedSampler);
    assert.deepStrictEqual(sampler['_root']['_ratio'], 0.0001);
    assert.ok(sampler['_remoteParentSampled'] instanceof AlwaysOnSampler);
    assert.ok(sampler['_remoteParentNotSampled'] instanceof AlwaysOnSampler);
    assert.ok(sampler['_localParentSampled'] instanceof AlwaysOffSampler);
    assert.ok(sampler['_localParentNotSampled'] instanceof AlwaysOffSampler);
  });
});
