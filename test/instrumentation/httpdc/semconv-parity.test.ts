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
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { it } from 'node:test';
import {
  Attributes,
  context,
  SamplingDecision,
  SpanKind,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import {
  AggregationTemporality,
  MeterProvider,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { HttpDcInstrumentation } from '../../../src/instrumentations/httpdc/httpdc';
import { TestMetricReader } from '../../utils';
import { httpRequest, isSupported } from './utils/utils';
import * as http from 'http';

it(
  'preserves the client destination across ESM and CommonJS imports',
  { skip: !isSupported() },
  () => {
    execFileSync(process.execPath, [
      '--require',
      'ts-node/register/transpile-only',
      require.resolve('./fixtures/esm-client.mjs'),
    ]);
  }
);

it(
  'exports the same stable HTTP spans and duration metrics as upstream',
  { skip: !isSupported() },
  async () => {
    const previous = process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
    process.env.OTEL_SEMCONV_STABILITY_OPT_IN = 'http/dup';
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    const server = http.createServer((request, response) => {
      const rpc = getRPCMetadata(context.active());
      if (rpc?.type === RPCType.HTTP) rpc.route = '/orders/:id';
      response.setHeader('X-Response-ID', 'response');
      response.statusCode = Number(request.headers['x-status']);
      response.end();
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;

      async function collect(
        instrumentation: HttpDcInstrumentation | HttpInstrumentation
      ) {
        const starts: Attributes[] = [];
        const exporter = new InMemorySpanExporter();
        const traces = new TracerProvider({
          spanProcessors: [new SimpleSpanProcessor({ exporter })],
          sampler: {
            shouldSample(_ctx, _id, _name, _kind, attrs) {
              starts.push({ ...attrs });
              return { decision: SamplingDecision.RECORD_AND_SAMPLED };
            },
            toString: () => 'capture request attributes',
          },
        });
        const reader = new TestMetricReader(AggregationTemporality.CUMULATIVE);
        const meters = new MeterProvider({ readers: [reader] });
        instrumentation.setTracerProvider(traces);
        instrumentation.setMeterProvider(meters);
        instrumentation.setConfig({
          headersToSpanAttributes: {
            client: {
              requestHeaders: ['X-Request-ID'],
              responseHeaders: ['X-Response-ID'],
            },
            server: {
              requestHeaders: ['X-Request-ID'],
              responseHeaders: ['X-Response-ID'],
            },
          },
        });
        instrumentation.enable();
        try {
          require('http');
          for (const status of [200, 404, 503]) {
            await httpRequest.get(
              `http://user:pass@127.0.0.1:${port}/orders/7?view=short&X-Amz-Credential=example`,
              {
                headers: {
                  'X-Request-ID': 'request',
                  'X-Status': status,
                  'X-Forwarded-For': '192.0.2.1:8080, 192.0.2.2',
                },
                agent: false,
              }
            );
          }
          await traces.forceFlush();
          // Each run opens different client sockets. All other attributes should agree.
          function comparable(attrs: Attributes) {
            const copy = { ...attrs };
            if (
              'network.peer.port' in copy &&
              copy['network.peer.port'] !== port
            ) {
              assert.ok(Number(copy['network.peer.port']) > 0);
              delete copy['network.peer.port'];
            }
            return copy;
          }
          const spans = exporter.getFinishedSpans().map((s) => ({
            kind: s.kind,
            name: s.name,
            status: s.status,
            attributes: comparable(s.attributes),
          }));
          assert.equal(spans.length, 6);
          const servers = spans.filter((s) => s.kind === SpanKind.SERVER);
          assert.equal(servers.length, 3);
          for (const span of servers)
            assert.equal(span.attributes['http.route'], '/orders/:id');
          const { resourceMetrics } = await reader.collect();
          const metrics = resourceMetrics.scopeMetrics.flatMap((scope) =>
            scope.metrics.map((metric) => ({
              name: metric.descriptor.name,
              unit: metric.descriptor.unit,
              attributes: metric.dataPoints.map((point) => point.attributes),
            }))
          );
          assert.equal(metrics.length, 2);
          return { starts: starts.map(comparable), spans, metrics };
        } finally {
          instrumentation.disable();
          await traces.shutdown();
          await meters.shutdown();
        }
      }

      const reference = new HttpInstrumentation({ enabled: false });
      const candidate = new HttpDcInstrumentation({ enabled: false });
      // The shared require hook caches core modules. Register both instrumentations
      // before its first require('http'), then enable only the one under test.
      candidate.enable();
      candidate.disable();
      const upstream = await collect(reference);
      const httpdc = await collect(candidate);
      assert.deepEqual(httpdc, upstream);
    } finally {
      if (previous === undefined)
        delete process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
      else process.env.OTEL_SEMCONV_STABILITY_OPT_IN = previous;
      context.disable();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);
