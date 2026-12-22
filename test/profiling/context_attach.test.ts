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
import assert from 'node:assert/strict';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileFunction } from 'node:vm';
import { context, ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import type { ContextManagementToken } from '@opentelemetry/api';
import { noopExtension } from '../../src/profiling';
import { SpanActivationRecordingContextManager } from '../../src/profiling/compatibility/SpanActivationRecordingContextManager';
import { SigprofProfilingContextManager } from '../../src/profiling/SigprofProfilingContextManager';
import { V8InterruptProfilingContextManager } from '../../src/profiling/V8InterruptProfilingContextManager';

const parent = trace.setSpanContext(ROOT_CONTEXT, {
  traceId: '1'.repeat(32),
  spanId: 'a'.repeat(16),
  traceFlags: TraceFlags.SAMPLED,
});
const child = trace.setSpanContext(parent, {
  traceId: '1'.repeat(32),
  spanId: 'b'.repeat(16),
  traceFlags: TraceFlags.SAMPLED,
});

for (const mode of ['signal', 'v8_interrupt', 'compatibility']) {
  it(`keeps ${mode} profiling labels in sync with context.attach()`, async (t) => {
    let storage: AsyncLocalStorage<Buffer | undefined>;
    const extension = {
      ...noopExtension(),
      getSampleCount: () => undefined,
      setContextStorage(value: object) {
        storage = value as typeof storage;
      },
      clearContextStorage() {},
      registerContext(_ctx: object, traceId: string, spanId: string) {
        return Buffer.from(traceId + spanId, 'hex');
      },
      isSupported: () => true,
      getDroppedSamples: () => undefined,
    };
    const stack: object[] = [];
    const recorder = {
      enterContext(ctx: object) {
        stack.push(ctx);
      },
      exitContext(ctx: object) {
        if (stack.at(-1) === ctx) stack.pop();
      },
    };
    const manager =
      mode === 'compatibility'
        ? new SpanActivationRecordingContextManager(recorder)
        : mode === 'signal'
          ? new SigprofProfilingContextManager(extension)
          : new V8InterruptProfilingContextManager(extension);
    context.setGlobalContextManager(manager.enable());
    t.after(() => context.disable());

    function check(expected: typeof ROOT_CONTEXT) {
      assert.equal(context.active(), expected);
      if (mode === 'compatibility') {
        assert.equal(
          stack.at(-1),
          expected === ROOT_CONTEXT ? undefined : expected
        );
      } else {
        const label = storage.getStore()?.subarray(16).toString('hex');
        assert.equal(label, trace.getSpanContext(expected)?.spanId);
      }
    }

    await context.with(parent, async () => {
      context.with(child, () => {
        const detached = context.attach(ROOT_CONTEXT);
        check(ROOT_CONTEXT);
        detached.dispose();
        check(child);
      });
      const sibling = setImmediate().then(() => check(parent));
      const attached = context.attach(child) as ContextManagementToken &
        Disposable;
      check(child);
      const detached = context.attach(ROOT_CONTEXT);
      check(ROOT_CONTEXT);
      detached.dispose();
      await sibling;
      check(child);
      attached.dispose();
      check(parent);
      context.with(child, () => {
        attached.dispose();
        attached[Symbol.dispose]();
        check(child);
      });
    });
    check(ROOT_CONTEXT);

    context.with(parent, () => {
      const attachment = context.with(parent, () => context.attach(child));
      // The SDK can skip a with() scope for the exact same context. The
      // sampler must follow whichever context tracing left active.
      check(context.active());
      attachment.dispose();
      check(parent);
    });

    await t.test(
      'restores the context and profiling label when a JavaScript using block exits',
      { skip: Number(process.versions.node.split('.')[0]) < 24 },
      () => {
        // Exercise native using even though the test build downlevels it.
        const usingBlock = compileFunction(
          'using scope = context.attach(ctx); work(); return scope;',
          ['context', 'ctx', 'work']
        );
        const closed: ContextManagementToken = usingBlock(context, child, () =>
          check(child)
        );
        check(ROOT_CONTEXT);

        context.with(parent, () => {
          closed.dispose();
          check(parent);
          const error = new Error('using block failed');
          assert.throws(
            () =>
              usingBlock(context, child, () => {
                check(child);
                throw error;
              }),
            (thrown) => thrown === error
          );
          check(parent);
        });
      }
    );
  });
}
