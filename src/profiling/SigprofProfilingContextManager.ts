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
import { logProfilingWarning } from './diagnostics';
import type { SignalSamplingExtension } from './types';

export class SigprofProfilingContextManager extends AsyncLocalStorageContextManager {
  private readonly _contextStorage = new AsyncLocalStorage<
    number | undefined
  >();
  // Zero caches a context without valid span IDs; undefined means a cache miss.
  private readonly _tokens = new WeakMap<Context, number>();
  private readonly _extension: SignalSamplingExtension;
  private _storageRegistered = false;
  private _registrationErrorLogged = false;

  constructor(
    extension = loadExtension() as SignalSamplingExtension | undefined
  ) {
    super();

    if (
      typeof extension?.setContextStorage !== 'function' ||
      typeof extension.clearContextStorage !== 'function' ||
      typeof extension.registerContext !== 'function'
    ) {
      throw new Error(
        'Signal sampling requires a native extension supporting signal sampling on this runtime.'
      );
    }
    this._extension = extension;

    this._registerStorage();
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    const token = this._tokens.get(context) ?? this._registerToken(context);
    // Clear any parent token when no token is available for this activation.
    return this._contextStorage.run(token === 0 ? undefined : token, () =>
      super.with(context, fn, thisArg, ...args)
    );
  }

  disable(): this {
    this._extension.clearContextStorage(this._contextStorage);
    this._storageRegistered = false;
    this._contextStorage.disable();
    return super.disable();
  }

  enable(): this {
    this._registerStorage();
    return super.enable();
  }

  private _registerStorage(): void {
    if (this._storageRegistered) {
      return;
    }

    // A positive Smi sentinel lets the native reader validate Node's current
    // AsyncContextFrame and this storage key. The native registry reserves 1;
    // it cannot identify a real context, including during re-registration.
    this._contextStorage.run(1, () => {
      this._extension.setContextStorage(this._contextStorage);
    });
    this._storageRegistered = true;
  }

  private _registerToken(context: Context): number {
    // Cached activations skip this path. Keep a boundary for custom Context or
    // Span implementations that throw while extracting or validating span IDs.
    try {
      const spanContext = trace.getSpanContext(context);
      if (!spanContext || !isSpanContextValid(spanContext)) {
        this._tokens.set(context, 0);
        return 0;
      }

      const token = this._extension.registerContext(
        context,
        spanContext.traceId,
        spanContext.spanId
      );
      // Capacity can become available after propagated Contexts are collected.
      // Cache successes only so a later activation can retry registration.
      if (token !== 0) this._tokens.set(context, token);
      return token;
    } catch (error) {
      if (!this._registrationErrorLogged) {
        this._registrationErrorLogged = true;
        logProfilingWarning(
          'Unable to register context for SIGPROF sampling. This activation will have no profiling labels. This warning is logged once.',
          error
        );
      }
      return 0;
    }
  }
}
