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

import { diag, ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import type { Context, SpanContext } from '@opentelemetry/api';
import { strict as assert } from 'node:assert';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { it } from 'node:test';
import type { TestContext } from 'node:test';
import { noopExtension } from '../../src/profiling';
import { SigprofProfilingContextManager } from '../../src/profiling/SigprofProfilingContextManager';
import type { SignalSamplingExtension } from '../../src/profiling/types';

const parentSpan: SpanContext = {
  traceId: '1'.repeat(32),
  spanId: 'a'.repeat(16),
  traceFlags: TraceFlags.SAMPLED,
};
const childSpan: SpanContext = {
  traceId: '2'.repeat(32),
  spanId: 'b'.repeat(16),
  traceFlags: TraceFlags.SAMPLED,
};
const parentContext = trace.setSpanContext(ROOT_CONTEXT, parentSpan);
const childContext = trace.setSpanContext(parentContext, childSpan);
const parentToken = {};
const childToken = {};

function managerHarness(
  t: TestContext,
  register: SignalSamplingExtension['registerContext'],
  logger: typeof diag.warn = () => {}
) {
  let storage: AsyncLocalStorage<object | 1 | undefined>;
  const registration = t.mock.fn(register);
  const warning = t.mock.method(diag, 'warn', logger);
  const extension: SignalSamplingExtension = {
    ...noopExtension(),
    isSupported: () => true,
    getDroppedSamples: () => undefined,
    setContextStorage(value) {
      // Observe the ALS instance through the native extension's public
      // registration contract, without accessing manager internals.
      storage = value as AsyncLocalStorage<object | 1 | undefined>;
    },
    clearContextStorage() {},
    registerContext: registration,
  };
  const manager = new SigprofProfilingContextManager(extension).enable();
  t.after(() => manager.disable());
  return { manager, registration, warning, token: () => storage.getStore() };
}

it('runs the application callback once with its original context, receiver, arguments, and result when registration throws', (t) => {
  const harness = managerHarness(t, () => {
    throw new Error('registration failed');
  });
  const receiver = { value: 7 };
  const argument = {};
  const result = {};
  let calls = 0;
  const actual = harness.manager.with(
    childContext,
    function (this: typeof receiver, number: number, object: object) {
      calls++;
      assert.strictEqual(this, receiver);
      assert.equal(number, 42);
      assert.strictEqual(object, argument);
      assert.strictEqual(harness.manager.active(), childContext);
      assert.strictEqual(harness.token(), undefined);
      return result;
    },
    receiver,
    42,
    argument
  );
  assert.strictEqual(actual, result);
  assert.equal(calls, 1);
  assert.equal(harness.registration.mock.callCount(), 1);
  assert.strictEqual(harness.manager.active(), ROOT_CONTEXT);
  assert.strictEqual(harness.token(), undefined);
});

for (const failure of ['throws', 'returns zero'] as const) {
  it(`clears the child token across async work and retries when registration ${failure}`, async (t) => {
    const harness = managerHarness(t, (owner) => {
      if (owner === childContext) {
        if (failure === 'throws') throw new Error('child registration failed');
        return 0;
      }
      return parentToken;
    });
    let childCalls = 0;
    await harness.manager.with(parentContext, async () => {
      for (let activation = 0; activation < 2; activation++) {
        assert.strictEqual(harness.token(), parentToken);
        const child = harness.manager.with(childContext, async () => {
          childCalls++;
          assert.strictEqual(harness.manager.active(), childContext);
          assert.strictEqual(harness.token(), undefined);
          await Promise.resolve();
          assert.strictEqual(harness.manager.active(), childContext);
          assert.strictEqual(harness.token(), undefined);
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          assert.strictEqual(harness.manager.active(), childContext);
          assert.strictEqual(harness.token(), undefined);
        });
        assert.strictEqual(harness.manager.active(), parentContext);
        assert.strictEqual(harness.token(), parentToken);
        await child;
        assert.strictEqual(harness.manager.active(), parentContext);
        assert.strictEqual(harness.token(), parentToken);
      }
    });
    assert.equal(childCalls, 2);
    assert.equal(harness.registration.mock.callCount(), 3);
    assert.equal(
      harness.warning.mock.callCount(),
      failure === 'throws' ? 1 : 0
    );
    assert.strictEqual(harness.manager.active(), ROOT_CONTEXT);
    assert.strictEqual(harness.token(), undefined);
  });
}

it('preserves application exceptions and rejected promises without retrying callbacks', async (t) => {
  const harness = managerHarness(t, (owner) => {
    if (owner === childContext) throw new Error('registration failed');
    return parentToken;
  });
  const syncError = new Error('application sync failure');
  let syncCalls = 0;
  // Successful token registration must not put application code inside the
  // profiling failure catch: otherwise this callback could be retried.
  assert.throws(
    () =>
      harness.manager.with(parentContext, () => {
        syncCalls++;
        assert.strictEqual(harness.manager.active(), parentContext);
        throw syncError;
      }),
    (error: unknown) => {
      assert.strictEqual(error, syncError);
      return true;
    }
  );
  assert.equal(syncCalls, 1);

  const asyncError = new Error('application async failure');
  const rejected = Promise.reject(asyncError);
  let asyncCalls = 0;
  const actual = harness.manager.with(childContext, () => {
    asyncCalls++;
    assert.strictEqual(harness.manager.active(), childContext);
    assert.strictEqual(harness.token(), undefined);
    return rejected;
  });
  assert.strictEqual(actual, rejected);
  await assert.rejects(actual, (error: unknown) => {
    assert.strictEqual(error, asyncError);
    return true;
  });
  assert.equal(asyncCalls, 1);
  assert.equal(harness.registration.mock.callCount(), 2);
  assert.strictEqual(harness.manager.active(), ROOT_CONTEXT);
  assert.strictEqual(harness.token(), undefined);
});

it('reuses contexts without valid spans without repeated extraction or native registration', (t) => {
  const harness = managerHarness(t, () => parentToken);
  const absentContext = ROOT_CONTEXT.setValue(Symbol('untraced-context'), true);
  const absentLookup = t.mock.method(absentContext, 'getValue');
  const invalidSpan = trace.wrapSpanContext({
    ...childSpan,
    spanId: '0'.repeat(16),
  });
  const invalidExtraction = t.mock.method(invalidSpan, 'spanContext');
  const invalidContext = trace.setSpan(parentContext, invalidSpan);
  const contexts = [absentContext, invalidContext];

  function activateUntracedContexts() {
    for (const context of contexts) {
      harness.manager.with(context, () => {
        assert.strictEqual(harness.manager.active(), context);
        assert.strictEqual(harness.token(), undefined);
      });
    }
  }
  for (let activation = 0; activation < 3; activation++)
    activateUntracedContexts();
  assert.equal(harness.registration.mock.callCount(), 0);

  // Reusing an untraced context must still clear a successfully registered
  // parent's profiling token and restore it after the child scope completes.
  harness.manager.with(parentContext, () => {
    assert.strictEqual(harness.token(), parentToken);
    activateUntracedContexts();
    assert.strictEqual(harness.token(), parentToken);
    assert.strictEqual(harness.manager.active(), parentContext);
  });
  assert.equal(absentLookup.mock.callCount(), 1);
  assert.equal(invalidExtraction.mock.callCount(), 1);
  assert.equal(harness.registration.mock.callCount(), 1);
  assert.equal(harness.warning.mock.callCount(), 0);
});

it('retries registration failures and capacity exhaustion, then caches successful tokens', (t) => {
  const attempts = new Map<Context, number>();
  const harness = managerHarness(t, (owner) => {
    const context = owner as Context;
    const attempt = (attempts.get(context) ?? 0) + 1;
    attempts.set(context, attempt);
    if (context === childContext && attempt === 1)
      throw new Error('temporary failure');
    if (context === parentContext && attempt === 1) return 0;
    return context === childContext ? childToken : parentToken;
  });
  for (const [context, token] of [
    [childContext, childToken],
    [parentContext, parentToken],
  ] as const) {
    assert.strictEqual(harness.manager.with(context, harness.token), undefined);
    assert.strictEqual(harness.manager.with(context, harness.token), token);
    assert.strictEqual(harness.manager.with(context, harness.token), token);
    assert.equal(attempts.get(context), 2);
  }
  assert.equal(harness.registration.mock.callCount(), 4);
  assert.equal(harness.warning.mock.callCount(), 1);
});

it('warns once per manager without letting a throwing diagnostic logger break repeated callbacks', (t) => {
  const harness = managerHarness(
    t,
    () => {
      throw new Error('persistent registration failure');
    },
    () => {
      throw new Error('diagnostic logger failed');
    }
  );
  let calls = 0;
  for (const context of [childContext, parentContext, childContext]) {
    harness.manager.with(context, () => {
      calls++;
      assert.strictEqual(harness.manager.active(), context);
      assert.strictEqual(harness.token(), undefined);
    });
  }
  assert.equal(calls, 3);
  assert.equal(harness.registration.mock.callCount(), 3);
  assert.equal(harness.warning.mock.callCount(), 1);
});

it('contains span-context extraction errors and retries them before caching a valid token', (t) => {
  const harness = managerHarness(t, () => childToken);
  const span = trace.wrapSpanContext(childSpan);
  let extractions = 0;
  t.mock.method(span, 'spanContext', () => {
    if (++extractions === 1) throw new Error('span context extraction failed');
    return childSpan;
  });
  const context = trace.setSpan(parentContext, span);
  let calls = 0;
  const actual = harness.manager.with(context, () => {
    calls++;
    assert.strictEqual(harness.manager.active(), context);
    assert.strictEqual(harness.token(), undefined);
    return 'callback result';
  });
  assert.equal(actual, 'callback result');
  assert.equal(calls, 1);
  assert.equal(harness.registration.mock.callCount(), 0);
  assert.strictEqual(harness.manager.with(context, harness.token), childToken);
  assert.strictEqual(harness.manager.with(context, harness.token), childToken);
  assert.equal(extractions, 2);
  assert.equal(harness.registration.mock.callCount(), 1);
  assert.equal(harness.warning.mock.callCount(), 1);
});
