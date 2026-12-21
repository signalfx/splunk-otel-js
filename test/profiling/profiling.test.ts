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

import { strict as assert } from 'assert';
import { beforeEach, describe, it } from 'node:test';
import { inspect } from 'util';

import { context, trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

import { start, stop } from '../../src';
import {
  _setDefaultOptions,
  defaultExporterFactory,
} from '../../src/profiling';
import { AsyncHooksContextManager } from '../../src/profiling/compatibility/AsyncHooksContextManager';
import { ProfilingStacktrace } from '../../src/profiling/types';
import {
  CpuProfile,
  HeapProfile,
  ProfilingExporter,
} from '../../src/profiling/types';

import { cleanEnvironment, sleep } from '../utils';
import { spinForSampling } from './integer_workload';
import { clearResource, getDetectedResource } from '../../src/resource';

describe('profiling', () => {
  describe('options', () => {
    beforeEach(() => {
      cleanEnvironment();
      clearResource();
    });

    it('sets default options when no options are provided', async () => {
      const options = _setDefaultOptions();
      await options.resource.waitForAsyncAttributes?.();
      const testResource = resourceFromAttributes({
        [ATTR_SERVICE_NAME]: '@splunk/otel',
      }).merge(getDetectedResource());
      await testResource.waitForAsyncAttributes?.();

      const { resource: defaultResource, ...defaultOtherAttrs } = options;

      assert.deepStrictEqual(defaultOtherAttrs, {
        serviceName: '@splunk/otel',
        endpoint: 'http://localhost:4318',
        callstackInterval: 1_000,
        collectionDuration: 30_000,
        exporterFactory: defaultExporterFactory,
        memoryProfilingEnabled: false,
        memoryProfilingOptions: undefined,
      });

      assert.deepStrictEqual(
        defaultResource.attributes,
        testResource.attributes
      );
    });

    it('uses options from environment', () => {
      process.env.SPLUNK_PROFILER_LOGS_ENDPOINT = 'collector:4444';
      process.env.OTEL_SERVICE_NAME = 'profiled-service';
      process.env.SPLUNK_PROFILER_CALL_STACK_INTERVAL = '100';

      const options = _setDefaultOptions();
      assert.deepStrictEqual(options.serviceName, 'profiled-service');
      assert.deepStrictEqual(options.endpoint, 'collector:4444');
      assert.deepStrictEqual(options.callstackInterval, 100);
    });

    it('prefers user passed options over environment variables', () => {
      process.env.SPLUNK_PROFILER_LOGS_ENDPOINT = 'collector:5555';
      process.env.OTEL_SERVICE_NAME = 'profiled-service';
      process.env.SPLUNK_PROFILER_CALL_STACK_INTERVAL = '200';

      const options = _setDefaultOptions({
        serviceName: 'foo',
        endpoint: 'localhost:1111',
        callstackInterval: 50,
      });
      assert.deepStrictEqual(options.serviceName, 'foo');
      assert.deepStrictEqual(options.endpoint, 'localhost:1111');
      assert.deepStrictEqual(options.callstackInterval, 50);
    });
  });

  describe('startProfiling', () => {
    it('exports compatibility-mode stacktraces with span IDs using the bundled async hooks manager', async (t) => {
      const previousSampler = process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
      // Compatibility mode is the default below Node 24 and an explicit selection on newer Node.
      if (Number(process.versions.node.split('.')[0]) < 24) {
        delete process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
      } else {
        process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = 'compatibility';
      }
      t.after(() => {
        if (previousSampler === undefined)
          delete process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER;
        else process.env.SPLUNK_PROFILER_CONTEXT_SAMPLER = previousSampler;
      });
      let sendCallCount = 0;
      const stacktracesReceived: ProfilingStacktrace[] = [];
      const exporter: ProfilingExporter = {
        async send(cpuProfile: CpuProfile) {
          const { stacktraces } = cpuProfile;
          sendCallCount += 1;
          stacktracesReceived.push(...stacktraces);
        },
        async sendHeapProfile(_profile: HeapProfile) {},
      };

      // enabling tracing is required for span information to be caught
      start({
        tracing: {
          serviceName: 'slow-service',
          spanExporterFactory: () => new InMemorySpanExporter(),
        },
        profiling: {
          serviceName: 'slow-service',
          callstackInterval: 50,
          collectionDuration: 500,
          exporterFactory: () => [exporter],
        },
      });

      assert.ok(
        context['_getContextManager']() instanceof AsyncHooksContextManager
      );

      const span = trace.getTracer('test-tracer').startSpan('test-span');
      const { spanId: expectedSpanId, traceId: expectedTraceId } =
        span.spanContext();

      const work = context.bind(
        trace.setSpan(context.active(), span),
        async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.strictEqual(trace.getActiveSpan(), span);
          spinForSampling(3_000);
          span.end();
        }
      );
      await work();

      await sleep(1000);
      const periodicSends = sendCallCount;
      await stop();

      // It might be possible all stacktraces will not be available,
      // due to the first few stacktraces having random timings
      // after a profiling run is started.
      const expectedStacktraces = 2;
      assert(
        stacktracesReceived.length >= expectedStacktraces,
        `expected at least ${expectedStacktraces}, got ${stacktracesReceived.length}`
      );

      assert(
        stacktracesReceived.some(({ spanId, traceId }) => {
          return (
            spanId?.toString('hex') === expectedSpanId &&
            traceId?.toString('hex') === expectedTraceId
          );
        }),
        `No stacktrace had span info: ${inspect(stacktracesReceived)}`
      );

      assert.ok(periodicSends > 0, 'Expected a periodic CPU profile');
      assert.equal(
        sendCallCount,
        periodicSends + 1,
        'Expected a final CPU profile on stop'
      );
    });
  });
});
