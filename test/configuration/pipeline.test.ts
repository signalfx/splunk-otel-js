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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  logs,
  metrics,
  propagation,
  ROOT_CONTEXT,
  SeverityNumber,
  trace,
  TraceFlags,
} from '@opentelemetry/api';
import { config } from '@opentelemetry/api-config';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import nock = require('nock');
import { start, stop } from '../../src';
import { cleanEnvironment } from '../utils';
import { withConfigFile } from './utils';
import { HttpDcInstrumentation } from '../../src/instrumentations/httpdc/httpdc';

test('file configuration drives instrumentation and all three OTLP/HTTP exports', async (t) => {
  cleanEnvironment();
  const dir = mkdtempSync(join(tmpdir(), 'splunk-yaml-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.OTEL_CONFIG_FILE = join(dir, 'config.yaml');
  process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-ambient=unexpected';
  process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'grpc';
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT =
    'http://from-env.invalid/traces';
  process.env.OTEL_TRACES_SAMPLER = 'always_off';
  const origin = 'http://collector.test:4318';
  writeFileSync(
    process.env.OTEL_CONFIG_FILE,
    `
file_format: "1.2"
log_level: error
propagator: {composite_list: tracecontext}
resource:
  attributes_list: service.name=file%20service
  schema_url: https://example.com/schema/1.2
tracer_provider:
  processors:
    - simple:
        exporter:
          otlp_http:
            endpoint: ${origin}
            encoding: json
            headers_list: x-source=list,x-encoded=a%20b
            headers: [{name: x-source, value: file}]
logger_provider:
  processors:
    - simple:
        exporter:
          otlp_http:
            endpoint: ${origin}/log
            encoding: json
meter_provider:
  readers:
    - periodic:
        exporter:
          otlp_http:
            endpoint: ${origin}/meter
            encoding: json
instrumentation/development:
  general:
    http:
      server:
        request_captured_headers: [x-from-file]
  js:
    '@opentelemetry/instrumentation-http':
      require_parent_for_outgoing_spans: true
`
  );
  const collector = nock(origin, { badheaders: ['x-ambient'] })
    .persist()
    .matchHeader('content-type', 'application/json');
  const recordFor =
    (key: string) =>
    (
      body: Record<
        string,
        {
          resource: {
            attributes: { key: string; value: { stringValue: string } }[];
          };
          schemaUrl: string;
        }[]
      >
    ) =>
      body[key]?.some(
        (item) =>
          item.schemaUrl === 'https://example.com/schema/1.2' &&
          item.resource.attributes.some(
            (a) =>
              a.key === 'service.name' && a.value.stringValue === 'file service'
          )
      );
  collector
    .post('/', recordFor('resourceSpans'))
    .matchHeader('x-source', 'file')
    .matchHeader('x-encoded', 'a b')
    .reply(200, {});
  collector.post('/log', recordFor('resourceLogs')).reply(200, {});
  collector.post('/meter', recordFor('resourceMetrics')).reply(200, {});
  t.after(() => nock.cleanAll());

  const http = new HttpInstrumentation({ enabled: false });
  const setMeterProvider = t.mock.method(http, 'setMeterProvider');
  start({ tracing: { instrumentations: [http] } });
  try {
    assert.equal(setMeterProvider.mock.callCount(), 1);
    assert.equal(
      setMeterProvider.mock.calls[0].arguments[0],
      metrics.getMeterProvider()
    );
    assert.equal(http.getConfig().requireParentforOutgoingSpans, true);
    assert.deepEqual(
      http.getConfig().headersToSpanAttributes?.server?.requestHeaders,
      ['x-from-file']
    );
    assert.ok(
      config
        .getConfigProvider()
        .getInstrumentationConfig(http.instrumentationName)
        .require_parent_for_outgoing_spans
    );
    const unsampledRemoteParent = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: TraceFlags.NONE,
      isRemote: true,
    });
    const span = trace
      .getTracer('test')
      .startSpan('file-span', {}, unsampledRemoteParent);
    const carrier: Record<string, string> = {};
    propagation.inject(trace.setSpan(ROOT_CONTEXT, span), carrier);
    span.end();
    assert.equal(
      span.spanContext().traceFlags & TraceFlags.SAMPLED,
      TraceFlags.SAMPLED,
      'YAML without a sampler samples children of unsampled parents'
    );
    assert.equal(carrier.traceparent.split('-')[2], span.spanContext().spanId);
    logs.getLogger('test').emit({ body: 'file-log' });
    metrics.getMeter('test').createCounter('file.counter').add(1);
  } finally {
    await stop();
  }
  collector.done();
  assert.deepEqual(propagation.fields(), []);
  assert.deepEqual(
    config.getConfigProvider().getGeneralInstrumentationConfig(),
    {}
  );
});

test('a logs-only file configures propagation, instrumentation and logger filters', async (t) => {
  cleanEnvironment();
  const dir = mkdtempSync(join(tmpdir(), 'splunk-logs-yaml-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.yml');
  process.env.OTEL_CONFIG_FILE = path;
  writeFileSync(
    path,
    `file_format: "1.2"
log_level: error
propagator: {composite_list: baggage}
logger_provider:
  processors: [{simple: {exporter: {console: null}}}]
  logger_configurator/development:
    default_config: {enabled: false}
    loggers:
      - {name: "app.?", config: {minimum_severity: warn2}}
instrumentation/development:
  general:
    http:
      server:
        request_captured_headers: [x-from-file]
  js:
    '@opentelemetry/instrumentation-httpdc':
      disable_outgoing_request_instrumentation: true
distribution:
  splunk:
    use_bundled_instrumentations: false
    instrumentations: {httpdc: {disabled: false}}
`
  );
  const configure = t.mock.method(
    HttpDcInstrumentation.prototype,
    'setConfigProvider'
  );
  start();
  try {
    const http = configure.mock.calls[0].this;
    assert.ok(http instanceof HttpDcInstrumentation);
    assert.deepEqual(
      http.getConfig().headersToSpanAttributes?.server?.requestHeaders,
      ['x-from-file']
    );
    assert.equal(http.getConfig().disableOutgoingRequestInstrumentation, true);
    assert.deepEqual(propagation.fields(), ['baggage']);
    assert.equal(
      trace.getTracer('test').startSpan('noop').isRecording(),
      false
    );
    assert.equal(
      logs.getLogger('app.a').enabled({ severityNumber: SeverityNumber.WARN2 }),
      true
    );
    assert.equal(
      logs.getLogger('app.a').enabled({ severityNumber: SeverityNumber.WARN }),
      false
    );
    assert.equal(logs.getLogger('App.a').enabled(), false);
    const ctx = propagation.extract(ROOT_CONTEXT, { baggage: 'a=b' });
    assert.equal(propagation.getBaggage(ctx)?.getEntry('a')?.value, 'b');
  } finally {
    await stop();
  }
  assert.deepEqual(propagation.fields(), []);
});

const baggageConfig = `file_format: "1.2"
log_level: error
propagator: {composite_list: baggage}
distribution:
  splunk:
    use_bundled_instrumentations: false
    instrumentations: {httpdc: {disabled: false}}
`;

test('a propagation-only file installs its propagator without registering instrumentations', async (t) => {
  cleanEnvironment();
  const configure = t.mock.method(
    HttpDcInstrumentation.prototype,
    'setConfigProvider'
  );
  withConfigFile(baggageConfig, (path) => {
    process.env.OTEL_CONFIG_FILE = path;
    start();
  });
  try {
    assert.deepEqual(propagation.fields(), ['baggage']);
    assert.equal(configure.mock.callCount(), 0);
    assert.equal(
      trace.getTracer('test').startSpan('noop').isRecording(),
      false
    );
  } finally {
    await stop();
  }
  assert.deepEqual(propagation.fields(), []);
});

test('releases the propagator when instrumentation setup throws', (t) => {
  cleanEnvironment();
  const failure = new Error('instrumentation setup failed');
  t.mock.method(HttpDcInstrumentation.prototype, 'setConfigProvider', () => {
    assert.deepEqual(propagation.fields(), ['baggage']);
    throw failure;
  });
  withConfigFile(baggageConfig, (path) => {
    process.env.OTEL_CONFIG_FILE = path;
    assert.throws(() => start({ logging: true }), failure);
  });
  assert.deepEqual(propagation.fields(), []);
});
