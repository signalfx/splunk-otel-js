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
  InstrumentType,
  MetricReader,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { callWithTimeout, TimeoutError } from '@opentelemetry/core';
import * as assert from 'assert';
import * as childProcess from 'child_process';
import { EventEmitter, once } from 'node:events';
import { mock, type Mock } from 'node:test';
import * as util from 'util';
import { Writable } from 'stream';
import {
  context,
  type DiagLogger,
  ProxyTracerProvider,
  trace,
  TracerProvider,
} from '@opentelemetry/api';
import { TracerProvider as SdkTracerProvider } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter as OTLPHttpTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
// eslint bugs and reports these as extraneous even though instanceof is used
// eslint-disable-next-line n/no-extraneous-import
import { OTLPMetricExporterBase } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPExporterBase } from '@opentelemetry/otlp-exporter-base';
import type { ProfilingExporter } from '../src/profiling/types';
import { clearResource, getDetectedResource } from '../src/resource';

const isConfigVarEntry = (key: string) => {
  const lowercased = key.toLowerCase();
  return (
    lowercased.includes('splunk_') ||
    lowercased.includes('signal_') ||
    lowercased.includes('otel_')
  );
};

/*
  Has a side-effect of deleting environment variables in the running process.
  To be used in tests to make sure:
  1. that we don't depend on the actual environment in the tests.
  2. there are no leaking setup between tests;
*/
export const cleanEnvironment = () => {
  clearResource();
  Object.keys(process.env)
    .filter(isConfigVarEntry)
    .forEach((key) => {
      delete process.env[key];
    });
};

export const sleep = (ms: number) => {
  return new Promise((r) => setTimeout(r, ms));
};

export function createMockDiagLogger() {
  return {
    error: mock.fn<DiagLogger['error']>(),
    warn: mock.fn<DiagLogger['warn']>(),
    info() {},
    debug() {},
    verbose() {},
  } satisfies DiagLogger;
}

export class TestProfilingExporter implements ProfilingExporter {
  private readonly events = new EventEmitter();
  private readonly firstExport = {
    cpu: once(this.events, 'cpu'),
    heap: once(this.events, 'heap'),
  };

  async send() {
    this.events.emit('cpu');
  }

  async sendHeapProfile() {
    this.events.emit('heap');
  }

  async waitForExport(kind: 'cpu' | 'heap') {
    try {
      await callWithTimeout(this.firstExport[kind], 5_000);
    } catch (error) {
      if (error instanceof TimeoutError) {
        assert.fail(`Timed out waiting for ${kind} profile export`);
      }
      throw error;
    }
  }
}

export class TestMetricReader extends MetricReader {
  constructor(public temporality: AggregationTemporality) {
    super();
  }
  selectAggregationTemporality(
    _instrumentType: InstrumentType
  ): AggregationTemporality {
    return this.temporality;
  }
  protected async onForceFlush() {}
  protected async onShutdown() {}
}

export function getMetricExporter(reader: MetricReader) {
  assert.ok(reader instanceof PeriodicExportingMetricReader);
  return reader['_exporter'];
}

export class TestLogStream {
  public stream: Writable;
  public record: Record<string, unknown> = {};

  constructor() {
    this.stream = new Writable({
      write: (chunk) => {
        this.record = JSON.parse(chunk);
      },
    });
  }
}

export function assertInjection(
  stream: TestLogStream,
  logger: any,
  extra: [string, any][] = [['service.name', 'test-service']]
) {
  const span = trace.getTracer('test').startSpan('main');
  const [traceId, spanId] = context.with(
    trace.setSpan(context.active(), span),
    () => {
      const tId = span.spanContext().traceId;
      const sId = span.spanContext().spanId;
      logger.info('my-log-message');
      return [tId, sId];
    }
  );

  assert.strictEqual(stream.record['trace_id'], traceId);
  assert.strictEqual(stream.record['span_id'], spanId);

  for (const [key, value] of extra || []) {
    assert.strictEqual(
      stream.record[key],
      value,
      `Invalid value for "${key}": ${util.inspect(stream.record[key])}`
    );
  }
}

export function calledWithExactly(mocked: any, expected: any) {
  const match = mocked.mock.calls.some((call: any) => {
    try {
      assert.deepStrictEqual(call.arguments[0], expected);
      return true;
    } catch {
      return false;
    }
  });

  assert.ok(match, `Expected call with: ${JSON.stringify(expected)} not found`);
}

export function calledOnceWithMatch<
  Options extends object,
  Rest extends unknown[],
>(
  mocked: Mock<(options: Options, ...args: Rest) => unknown>,
  expected: NoInfer<Partial<Options>>
) {
  const calls = mocked.mock.calls;
  assert.strictEqual(
    calls.length,
    1,
    'calledOnceWithMatch can only be used with a single call'
  );

  const [actual] = calls[0].arguments;
  for (const key in expected) {
    assert.deepEqual(actual[key], expected[key], `key ${key} does not match`);
  }
}

export function exporterUrl(exporter: any) {
  if (exporter instanceof OTLPExporterBase) {
    const transport = exporter['_delegate']['_transport']['_transport'];
    if (transport['_parameters']) {
      return transport['_parameters'].url;
    }

    return transport['_transport']['_parameters'].url;
  }

  return undefined;
}

export function exporterHeaders(exporter: any) {
  if (exporter instanceof OTLPHttpTraceExporter) {
    return exporter['_delegate']['_transport']['_transport'][
      '_parameters'
    ].headers();
  }

  if (exporter instanceof OTLPMetricExporterBase) {
    const transport = exporter['_delegate']['_transport']['_transport'];
    return transport['_parameters'].headers();
  }

  return {};
}

function run(cmd: string) {
  try {
    const proc = childProcess.spawnSync(cmd, {
      shell: true,
    });
    const output = Buffer.concat(
      proc.output.filter((c) => c) as Buffer[]
    ).toString('utf8');
    if (proc.status !== 0) {
      console.error('Failed run command:', cmd);
      console.error(output);
    }
    return {
      code: proc.status,
      output,
    };
  } catch (e) {
    console.log(e);
    return;
  }
}

export function startContainer(cmd: string) {
  const task = run(cmd);

  if (task && task.code !== 0) {
    console.error(task.output);
    return false;
  }

  return true;
}

export function stopContainer(container: string) {
  run(`docker stop ${container}`);
}

export function getSdkTracerProvider(tracerProvider: TracerProvider) {
  assert.ok(tracerProvider instanceof ProxyTracerProvider);
  const provider = tracerProvider.getDelegate();
  assert.ok(provider instanceof SdkTracerProvider);
  return provider;
}

export function getSpanProcessors(tracerProvider: TracerProvider) {
  return getSdkTracerProvider(tracerProvider)['_activeSpanProcessor'][
    '_spanProcessors'
  ];
}

export function detectResource() {
  clearResource();
  return getDetectedResource();
}
