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
import type { Context, ContextManagementToken } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';

export abstract class SamplingContextManager<
  Token,
> extends AsyncLocalStorageContextManager {
  protected readonly _contextStorage = new AsyncLocalStorage<
    Token | undefined
  >();
  protected abstract _token(context: Context): Token | undefined;

  override with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    const token = this._token(context);
    const callerContext = this.active();
    const callerToken = this._contextStorage.getStore();
    if (token !== callerToken) this._contextStorage.enterWith(token);
    try {
      return super.with(context, fn, thisArg, ...args);
    } finally {
      // Distinct contexts can share a sampling token. A nested attach() can
      // change it even when a sampling-store run() would have skipped its scope.
      // Restore the caller's token when the SDK restores the caller's context.
      if (
        this._contextStorage.getStore() !== callerToken &&
        this.active() === callerContext
      ) {
        this._contextStorage.enterWith(callerToken);
      }
    }
  }

  override attach(context: Context): ContextManagementToken & Disposable {
    const token = this._token(context);
    const previous = this._contextStorage.getStore();
    const scope = super.attach(context);
    this._contextStorage.enterWith(token);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      scope.dispose();
      this._contextStorage.enterWith(previous);
      disposed = true;
    };
    return { dispose, [Symbol.dispose]: dispose };
  }

  override disable(): this {
    this._contextStorage.disable();
    return super.disable();
  }
}
