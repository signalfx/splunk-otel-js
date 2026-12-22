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
import {
  afterEach,
  beforeEach,
  describe,
  it,
  mock,
  type Mock,
} from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { diag, DiagLogLevel } from '@opentelemetry/api';
import { emptyResource } from '@opentelemetry/resources';
import { start, stop } from '../src';
import * as logging from '../src/logging';
import * as metrics from '../src/metrics';
import * as profiling from '../src/profiling';
import * as tracing from '../src/tracing';
import { defaultPropagatorFactory } from '../src/tracing/options';

import * as utils from './utils';

const CONFIG = {
  general: {
    accessToken: 'accessToken',
    endpoint: 'http://localhost:4318',
    serviceName: 'serviceName',
  },
  metrics: {
    exportIntervalMillis: 1_000,
  },
  profiling: {
    callstackInterval: 10,
    collectionDuration: 1_000,
    resourceFactory: emptyResource,
  },
  tracing: {
    captureHttpRequestUriParams: ['id'],
    instrumentations: [],
    propagatorFactory: defaultPropagatorFactory,
    serverTimingEnabled: true,
    spanExporterFactory: () => [],
    spanProcessorFactory: () => [],
    tracerConfig: { resource: emptyResource() },
  },
};

interface SignalMocks {
  start: {
    logging: Mock<typeof logging.startLogging>;
    metrics: Mock<typeof metrics.startMetrics>;
    profiling: Mock<typeof profiling.startProfiling>;
    tracing: Mock<typeof tracing.startTracing>;
  };
  stop: {
    logging: Mock<ReturnType<typeof logging.startLogging>['stop']>;
    metrics: Mock<ReturnType<typeof metrics.startMetrics>['stop']>;
    profiling: Mock<ReturnType<typeof profiling.startProfiling>['stop']>;
    tracing: Mock<typeof tracing.stopTracing>;
  };
}

function mockSignals() {
  const stop: SignalMocks['stop'] = {
    logging: mock.fn(async () => {}),
    metrics: mock.fn(async () => {}),
    profiling: mock.fn(async () => {}),
    tracing: mock.method(tracing, 'stopTracing', async () => {}),
  };
  const start: SignalMocks['start'] = {
    logging: mock.method(logging, 'startLogging', () => ({
      stop: stop.logging,
    })),
    metrics: mock.method(metrics, 'startMetrics', () => ({
      stop: stop.metrics,
    })),
    profiling: mock.method(profiling, 'startProfiling', () => ({
      started: true,
      memoryStarted: false,
      stop: stop.profiling,
    })),
    tracing: mock.method(tracing, 'startTracing', () => true),
  };
  return { start, stop };
}

function assertCalled(
  mocks: SignalMocks['start' | 'stop'],
  expected: (keyof SignalMocks['start'])[]
) {
  for (const signal of [
    'tracing',
    'metrics',
    'profiling',
    'logging',
  ] as const) {
    assert.equal(
      mocks[signal].mock.callCount(),
      expected.includes(signal) ? 1 : 0,
      signal
    );
  }
}

describe('start', () => {
  let signals: SignalMocks;

  beforeEach(utils.cleanEnvironment);

  beforeEach(() => {
    signals = mockSignals();
  });

  afterEach(async () => {
    await stop();
  });

  describe('toggling signals', () => {
    it('should run only enable tracing by default', async () => {
      start();
      assertCalled(signals.start, ['tracing']);

      await stop();
      assertCalled(signals.stop, ['tracing']);
    });

    it('should allow toggling signals via boolean', async () => {
      start({
        metrics: true,
        profiling: true,
        tracing: false,
        logging: true,
      });
      assertCalled(signals.start, ['metrics', 'profiling', 'logging']);

      await stop();
      assertCalled(signals.stop, ['metrics', 'profiling', 'logging']);
    });

    it('should allow toggling signals via env', async () => {
      process.env.SPLUNK_METRICS_ENABLED = 'y';
      process.env.SPLUNK_PROFILER_ENABLED = '1';
      process.env.SPLUNK_TRACING_ENABLED = 'no';
      process.env.SPLUNK_AUTOMATIC_LOG_COLLECTION = 'true';

      start();
      assertCalled(signals.start, ['profiling', 'metrics', 'logging']);

      await stop();
      assertCalled(signals.stop, ['profiling', 'metrics', 'logging']);
    });

    it('should throw if start called multiple times', async () => {
      start();
      assert.throws(() => start());

      assertCalled(signals.start, ['tracing']);

      await stop();
      assertCalled(signals.stop, ['tracing']);
    });

    it('does not add extra configuration arguments to signals', () => {
      start({
        accessToken: 'xyz',
        endpoint: 'localhost:1111',
        serviceName: 'test',
        logLevel: 'debug',
        profiling: true,
        metrics: true,
        logging: true,
      });

      utils.calledOnceWithMatch(signals.start.tracing, {
        accessToken: 'xyz',
        endpoint: 'localhost:1111',
        serviceName: 'test',
        serverTimingEnabled: true,
        captureHttpRequestUriParams: [],
      });

      utils.calledOnceWithMatch(signals.start.profiling, {
        endpoint: 'localhost:1111',
        serviceName: 'test',
      });

      utils.calledOnceWithMatch(signals.start.metrics, {
        accessToken: 'xyz',
        endpoint: 'localhost:1111',
        serviceName: 'test',
      });

      utils.calledOnceWithMatch(signals.start.logging, {
        //accessToken: 'xyz',// FIXME logging doesn't use accessToken atm cause no ingest
        endpoint: 'localhost:1111',
        serviceName: 'test',
      });
    });
  });

  describe('shutdown', () => {
    it('makes overlapping stop calls wait for the remaining signals after a failure', async () => {
      const loggingFailure = new Error('logging shutdown failed');
      let finishMetrics!: () => void;
      const metricsShutdown = new Promise<void>((resolve) => {
        finishMetrics = resolve;
      });
      signals.stop.logging.mock.mockImplementationOnce(async () => {
        throw loggingFailure;
      });
      signals.stop.metrics.mock.mockImplementationOnce(() => metricsShutdown);
      start({ tracing: false, logging: true, metrics: true });

      const shutdowns = [stop(), stop()];
      const results = Promise.allSettled(shutdowns);
      const pending = Symbol();
      try {
        assert.equal(
          await Promise.race([...shutdowns, setImmediate(pending)]),
          pending
        );
      } finally {
        finishMetrics();
        await results;
      }
      for (const result of await results) {
        assert.ok(result.status === 'rejected');
        assert.equal(result.reason, loggingFailure);
      }
      assertCalled(signals.stop, ['logging', 'metrics']);
    });

    it('reports synchronous and asynchronous shutdown failures together', async () => {
      const loggingFailure = new Error('logging shutdown failed');
      const metricsFailure = new Error('metrics shutdown failed');
      signals.stop.logging.mock.mockImplementationOnce(() => {
        throw loggingFailure;
      });
      signals.stop.metrics.mock.mockImplementationOnce(async () => {
        throw metricsFailure;
      });
      start({ tracing: false, logging: true, metrics: true });

      await assert.rejects(stop(), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [loggingFailure, metricsFailure]);
        return true;
      });
      await stop();
      assertCalled(signals.stop, ['logging', 'metrics']);
    });
  });

  describe('configuration', () => {
    it('works with partial configurations', () => {
      start({
        ...CONFIG.general,
        profiling: {},
        tracing: {},
        metrics: {},
        logging: {},
      });

      assertCalled(signals.start, [
        'tracing',
        'profiling',
        'metrics',
        'logging',
      ]);
    });

    it('works if all the configuration options are passed', () => {
      start({
        ...CONFIG.general,
        profiling: {
          endpoint: CONFIG.general.endpoint,
          serviceName: CONFIG.general.serviceName,
          ...CONFIG.profiling,
        },
        tracing: {
          ...CONFIG.general,
          ...CONFIG.tracing,
        },
        metrics: {
          ...CONFIG.general,
          ...CONFIG.metrics,
        },
      });

      assertCalled(signals.start, ['tracing', 'profiling', 'metrics']);
    });

    it('throws if invalid configuration options are passed', () => {
      assert.throws(
        () =>
          start({
            // @ts-expect-error Exercise validation of invalid JavaScript input.
            extraneous: 'extraneous',
          }),
        /extraneous/
      );

      assertCalled(signals.start, []);
    });
  });

  describe('diagnostic logging', () => {
    let setLoggerSpy: Mock<typeof diag.setLogger>;
    let warnSpy: Mock<typeof diag.warn>;

    beforeEach(() => {
      utils.cleanEnvironment();
      setLoggerSpy = mock.method(diag, 'setLogger');
      warnSpy = mock.method(diag, 'warn');
    });

    afterEach(() => {
      setLoggerSpy.mock.resetCalls();
      warnSpy.mock.resetCalls();
    });

    it('does not enable diagnostic logging by default', () => {
      start();
      assert.strictEqual(setLoggerSpy.mock.callCount(), 0);
    });

    it('does not enable diagnostic logging via explicit config', () => {
      start({ logLevel: 'none' });
      assert.strictEqual(setLoggerSpy.mock.callCount(), 0);
    });

    it('is possible to enable diag logging via config', () => {
      start({ logLevel: 'debug' });
      assert.strictEqual(setLoggerSpy.mock.callCount(), 1);
      assert.strictEqual(
        setLoggerSpy.mock.calls[0].arguments[1],
        DiagLogLevel.DEBUG
      );
    });

    it('is possible to enable diag logging via env vars', () => {
      process.env.OTEL_LOG_LEVEL = 'info';
      start();
      assert.strictEqual(setLoggerSpy.mock.callCount(), 1);
      assert.strictEqual(
        setLoggerSpy.mock.calls[0].arguments[1],
        DiagLogLevel.INFO
      );
    });

    it('prefers programmatic config over env var', () => {
      process.env.OTEL_LOG_LEVEL = 'debug';
      start({ logLevel: 'info' });
      assert.strictEqual(setLoggerSpy.mock.callCount(), 1);
      assert.strictEqual(
        setLoggerSpy.mock.calls[0].arguments[1],
        DiagLogLevel.INFO
      );
    });

    it('logs a warning when service name is not set', () => {
      start({ logLevel: 'info' });
      utils.calledWithExactly(
        warnSpy,
        'service.name attribute is not set, your service is unnamed and will be difficult to identify. ' +
          'Set your service name using the OTEL_RESOURCE_ATTRIBUTES environment variable. ' +
          'E.g. OTEL_RESOURCE_ATTRIBUTES="service.name=<YOUR_SERVICE_NAME_HERE>"'
      );
    });
  });
});
