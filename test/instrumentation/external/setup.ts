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
import { TracerProvider } from '@opentelemetry/sdk-trace';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { Instrumentation } from '@opentelemetry/instrumentation';
import {
  context,
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
  propagation,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';

diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.ERROR);

export const exporter = new InMemorySpanExporter();
export const provider: TracerProvider = new TracerProvider({
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'instrumentations-test',
  }),
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
export let instrumentation: Instrumentation | undefined = undefined;

export function registerProvider() {
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable()
  );
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [
        new W3CTraceContextPropagator(),
        new W3CBaggagePropagator(),
      ],
    })
  );
  trace.setGlobalTracerProvider(provider);
}

export function getTestSpans() {
  return exporter.getFinishedSpans();
}

export function setInstrumentation(instr: Instrumentation) {
  instr.setTracerProvider(provider);
  instrumentation = instr;
}

type SqliteCallback = (error: Error | null) => void;
type SqliteStatementCallback = (
  this: { changes: number; lastID: number },
  error: Error | null,
  rows: unknown[]
) => void;
type SqliteParameters =
  | readonly unknown[]
  | Record<string, unknown>
  | string
  | number
  | boolean
  | Buffer
  | null;

export class MockSqlite3Db {
  constructor(
    _db: string,
    modeOrCallback?: number | SqliteCallback,
    done?: SqliteCallback
  ) {
    const callback =
      done ??
      (typeof modeOrCallback === 'function' ? modeOrCallback : undefined);
    setImmediate(() => callback?.(null));
  }

  run(
    query: string,
    params?: SqliteParameters | SqliteStatementCallback,
    done?: SqliteStatementCallback
  ) {
    this._noop(query, params, done);
  }

  all(
    query: string,
    params?: SqliteParameters | SqliteStatementCallback,
    done?: SqliteStatementCallback
  ) {
    this._noop(query, params, done);
  }

  close(callback?: SqliteCallback) {
    if (typeof callback === 'function') {
      callback(null);
    }
  }

  _noop(
    _query: string,
    params?: SqliteParameters | SqliteStatementCallback,
    done?: SqliteStatementCallback
  ) {
    const callback =
      done ?? (typeof params === 'function' ? params : undefined);
    setImmediate(() => callback?.call({ changes: 0, lastID: 0 }, null, []));
  }
}

export const sqlite3MockModule = {
  Database: MockSqlite3Db,
};
