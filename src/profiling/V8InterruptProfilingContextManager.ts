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
import { AsyncLocalStorage } from 'node:async_hooks';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import type { Context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { loadExtension } from '.';
import { logProfilingError } from './diagnostics';
import type { ContextSamplingExtension } from './types';

/** Propagates a private sampling token alongside the OpenTelemetry context. */
export class V8InterruptProfilingContextManager extends AsyncLocalStorageContextManager {
  private readonly _contextStorage = new AsyncLocalStorage<
    Buffer | undefined
  >();
  private readonly _tokens = new WeakMap<Context, Buffer | undefined>();
  private _tokenErrorLogged = false;

  constructor(
    extension = loadExtension() as ContextSamplingExtension | undefined
  ) {
    super();

    if (typeof extension?.setContextStorage !== 'function') {
      throw new Error(
        'V8 interrupt sampling requires Node.js 24+ and a compatible native extension.'
      );
    }

    // ALS skips run(undefined) when its current store is already undefined.
    // Establish a temporary store first so registration can validate that
    // Node's current AsyncContextFrame contains this storage instance.
    this._contextStorage.run(Buffer.alloc(0), () => {
      this._contextStorage.run(undefined, () => {
        extension.setContextStorage(this._contextStorage);
      });
    });
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this._contextStorage.run(this._token(context), () =>
      super.with(context, fn, thisArg, ...args)
    );
  }

  disable(): this {
    this._contextStorage.disable();
    return super.disable();
  }

  private _token(context: Context): Buffer | undefined {
    if (this._tokens.has(context)) {
      return this._tokens.get(context);
    }

    try {
      const spanContext = trace.getSpanContext(context);
      // The native sampler copies the 16-byte trace ID followed by the 8-byte span ID.
      const token =
        spanContext && isSpanContextValid(spanContext)
          ? Buffer.from(spanContext.traceId + spanContext.spanId, 'hex')
          : undefined;
      this._tokens.set(context, token);
      return token;
    } catch (error) {
      if (!this._tokenErrorLogged) {
        this._tokenErrorLogged = true;
        logProfilingError(
          'Unable to read the span IDs for v8_interrupt sampling.',
          error
        );
      }
      return undefined;
    }
  }
}
