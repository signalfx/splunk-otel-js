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
import { describe, before, beforeEach, afterEach, after, it } from 'node:test';
import { once } from 'node:events';
import {
  AggregationTemporality,
  DataPointType,
  MeterProvider,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import {
  ATTR_ERROR_TYPE,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_HTTP_ROUTE,
  ATTR_NETWORK_PROTOCOL_VERSION,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ATTR_URL_SCHEME,
} from '@opentelemetry/semantic-conventions';
import * as assert from 'assert';
import { HttpDcInstrumentation } from '../../../src/instrumentations/httpdc/httpdc';
import { httpRequest, isSupported } from './utils/utils';
import { TestMetricReader } from '../../utils';
import { context, SpanKind, SpanStatusCode } from '@opentelemetry/api';
const instrumentation = new HttpDcInstrumentation();
instrumentation.enable();
instrumentation.disable();

import * as http from 'http';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';

let server: http.Server;
const serverPort = 22446;
const protocol = 'http';
const hostname = 'localhost';
const pathname = '/test';
const exporter = new InMemorySpanExporter();
const tracerProvider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});

const metricReader = new TestMetricReader(AggregationTemporality.DELTA);
const meterProvider = new MeterProvider({ readers: [metricReader] });

instrumentation.setTracerProvider(tracerProvider);
instrumentation.setMeterProvider(meterProvider);

describe('metrics', { skip: !isSupported() }, () => {
  let streamingResponse: http.ServerResponse;

  beforeEach(() => {
    exporter.reset();
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable()
    );
    instrumentation['_updateMetricInstruments']();
  });

  afterEach(() => {
    context.disable();
  });

  before(() => {
    instrumentation.enable();
    server = http.createServer((request, response) => {
      const rpcData = getRPCMetadata(context.active());
      assert.ok(rpcData);
      assert.strictEqual(rpcData.type, RPCType.HTTP);
      assert.strictEqual(rpcData.route, undefined);
      rpcData.route = 'TheRoute';
      if (request.url === '/stream') {
        streamingResponse = response;
        response.write('first chunk');
        return;
      }
      if (request.url === '/missing') response.statusCode = 404;
      if (request.url === '/unavailable') response.statusCode = 503;
      response.end('Test Server Response');
    });
    server.listen(serverPort);
  });

  after(() => {
    server.close();
    instrumentation.disable();
  });
  it('should add server/client duration metrics', async () => {
    const requestCount = 3;
    for (let i = 0; i < requestCount; i++) {
      await httpRequest.get(
        `${protocol}://${hostname}:${serverPort}${pathname}`
      );
    }

    let { resourceMetrics } = await metricReader.collect();
    let scopeMetrics = resourceMetrics.scopeMetrics;
    assert.strictEqual(scopeMetrics.length, 1, 'scopeMetrics count');
    let metrics = scopeMetrics[0].metrics;
    assert.strictEqual(metrics.length, 2, 'metrics count');
    assert.strictEqual(metrics[0].dataPointType, DataPointType.HISTOGRAM);
    assert.strictEqual(
      metrics[0].descriptor.description,
      'Duration of HTTP server requests.'
    );
    assert.strictEqual(
      metrics[0].descriptor.name,
      'http.server.request.duration'
    );
    assert.strictEqual(metrics[0].descriptor.unit, 's');
    assert.strictEqual(metrics[0].dataPoints.length, 1);
    assert.strictEqual(
      (metrics[0].dataPoints[0].value as any).count,
      requestCount
    );
    assert.deepStrictEqual(metrics[0].dataPoints[0].attributes, {
      [ATTR_HTTP_REQUEST_METHOD]: 'GET',
      [ATTR_URL_SCHEME]: 'http',
      [ATTR_HTTP_RESPONSE_STATUS_CODE]: 200,
      [ATTR_NETWORK_PROTOCOL_VERSION]: '1.1',
      [ATTR_HTTP_ROUTE]: 'TheRoute',
    });

    assert.strictEqual(metrics[1].dataPointType, DataPointType.HISTOGRAM);
    assert.strictEqual(
      metrics[1].descriptor.description,
      'Duration of HTTP client requests.'
    );
    assert.strictEqual(
      metrics[1].descriptor.name,
      'http.client.request.duration'
    );
    assert.strictEqual(metrics[1].descriptor.unit, 's');
    assert.strictEqual(metrics[1].dataPoints.length, 1);
    assert.strictEqual(
      (metrics[1].dataPoints[0].value as any).count,
      requestCount
    );

    assert.deepStrictEqual(metrics[1].dataPoints[0].attributes, {
      [ATTR_HTTP_REQUEST_METHOD]: 'GET',
      [ATTR_SERVER_ADDRESS]: 'localhost',
      [ATTR_SERVER_PORT]: serverPort,
      [ATTR_NETWORK_PROTOCOL_VERSION]: '1.1',
      [ATTR_HTTP_RESPONSE_STATUS_CODE]: 200,
    });

    assert.throws(() =>
      http.request({
        hostname,
        port: serverPort,
        pathname,
        headers: { cookie: undefined },
      })
    );

    ({ resourceMetrics } = await metricReader.collect());
    scopeMetrics = resourceMetrics.scopeMetrics;
    assert.strictEqual(scopeMetrics.length, 1, 'scopeMetrics count');
    metrics = scopeMetrics[0].metrics;
    assert.strictEqual(metrics.length, 1, 'metrics count');
    assert.strictEqual(metrics[0].dataPointType, DataPointType.HISTOGRAM);
    assert.strictEqual(
      metrics[0].descriptor.description,
      'Duration of HTTP client requests.'
    );
    assert.strictEqual(
      metrics[0].descriptor.name,
      'http.client.request.duration'
    );
    assert.strictEqual(metrics[0].descriptor.unit, 's');
    assert.strictEqual(metrics[0].dataPoints.length, 1);
    assert.strictEqual((metrics[0].dataPoints[0].value as any).count, 1);

    assert.deepStrictEqual(metrics[0].dataPoints[0].attributes, {
      [ATTR_HTTP_REQUEST_METHOD]: 'GET',
      [ATTR_SERVER_ADDRESS]: 'localhost',
      [ATTR_SERVER_PORT]: serverPort,
      [ATTR_ERROR_TYPE]: 'TypeError',
    });
  });

  it('records HTTP errors by status code and span kind', async () => {
    for (const [path, status] of [
      ['/missing', 404],
      ['/unavailable', 503],
    ] as const) {
      await httpRequest.get(`${protocol}://${hostname}:${serverPort}${path}`);
      const { resourceMetrics } = await metricReader.collect();
      const metrics = resourceMetrics.scopeMetrics[0].metrics;
      assert.strictEqual(metrics.length, 2);
      for (const metric of metrics) {
        const { attributes } = metric.dataPoints[0];
        assert.strictEqual(attributes[ATTR_HTTP_RESPONSE_STATUS_CODE], status);
        const isError =
          metric.descriptor.name === 'http.client.request.duration' ||
          status >= 500;
        assert.strictEqual(
          attributes[ATTR_ERROR_TYPE],
          isError ? String(status) : undefined
        );
      }
    }
  });

  for (const interrupted of [false, true]) {
    it(`measures a streamed response through ${interrupted ? 'a connection error' : 'the final chunk'}`, async () => {
      const response = await new Promise<http.IncomingMessage>(
        (resolve, reject) => {
          http
            .get(`http://${hostname}:${serverPort}/stream`, resolve)
            .on('error', reject);
        }
      );
      await once(response, 'data');
      try {
        assert.strictEqual(exporter.getFinishedSpans().length, 0);
        const beforeEnd = await metricReader.collect();
        assert.strictEqual(beforeEnd.resourceMetrics.scopeMetrics.length, 0);
      } finally {
        if (interrupted) {
          const completed = Promise.all([
            once(response, 'error'),
            once(streamingResponse, 'close'),
          ]);
          streamingResponse.destroy();
          await completed;
        } else {
          const completed = once(response, 'end');
          streamingResponse.end('final chunk');
          await completed;
        }
      }
      const spans = exporter.getFinishedSpans();
      assert.strictEqual(spans.length, 2);
      const { resourceMetrics } = await metricReader.collect();
      const metrics = resourceMetrics.scopeMetrics[0].metrics;
      assert.strictEqual(metrics.length, 2);
      for (const span of spans) {
        const kind = span.kind === SpanKind.SERVER ? 'server' : 'client';
        const metric = metrics.find(
          (m) => m.descriptor.name === `http.${kind}.request.duration`
        );
        assert.ok(metric && metric.dataPointType === DataPointType.HISTOGRAM);
        assert.strictEqual(metric.dataPoints.length, 1);
        const point = metric.dataPoints[0];
        assert.strictEqual(point.value.count, 1);
        assert.strictEqual(
          point.attributes[ATTR_HTTP_RESPONSE_STATUS_CODE],
          200
        );
        const expected = interrupted
          ? span.kind === SpanKind.SERVER
            ? 'ERR_STREAM_PREMATURE_CLOSE'
            : 'Error'
          : undefined;
        assert.strictEqual(point.attributes[ATTR_ERROR_TYPE], expected);
        assert.strictEqual(span.attributes[ATTR_ERROR_TYPE], expected);
        assert.strictEqual(
          span.status.code,
          interrupted ? SpanStatusCode.ERROR : SpanStatusCode.UNSET
        );
      }
    });
  }
});
