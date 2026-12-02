/*
 * Copyright Splunk Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { SpanContext } from '@opentelemetry/api';
import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import type { SignalSamplingExtension } from '../../../src/profiling/types';
import { spinForSampling } from '../integer_workload';
import { assertFunctionSamples } from '../signal_sampling_assertions';

const extension: SignalSamplingExtension =
  require('../../../src/native_ext').signalSampling;
const storage = new AsyncLocalStorage<object | 1>();
const first = {
  traceId: '1'.repeat(32),
  spanId: 'a'.repeat(16),
  traceFlags: 1,
};
const second = {
  traceId: '2'.repeat(32),
  spanId: 'b'.repeat(16),
  traceFlags: 1,
};

function register(span: SpanContext) {
  // Only the propagated token can keep this registration alive.
  return extension.registerContext({}, span.traceId, span.spanId);
}

function work() {
  spinForSampling(50);
}

function saveFirstFrame() {
  const token = register(first);
  assert.ok(token);
  return storage.run(token, () => AsyncLocalStorage.snapshot());
}

function useSecondSlot() {
  const token = register(second);
  assert.ok(token, 'GC must make the second slot available again');
  storage.run(token, function secondSlotWork() {
    assert.equal(register(first), 0, 'Both remaining slots are in use');
    work();
  });
}

async function main() {
  const gc: ((options?: { type: 'minor' }) => void) | undefined = global.gc;
  assert.ok(gc);
  storage.run(1, () => extension.setContextStorage(storage));
  // Leave two slots available in the real registry.
  const reserved = Array.from({ length: 65_536 - 2 }, () =>
    extension.registerContext(second, second.traceId, second.spanId)
  );
  assert.ok(reserved.every(Boolean));

  let resume: ReturnType<typeof saveFirstFrame> | undefined = saveFirstFrame();
  gc();
  // With the frame pinning one slot, pass the other slot's old retirement limit.
  for (let reuse = 0; reuse < 32_768; reuse++) {
    if (!register(second)) {
      gc(); // A promoted token needs a full collection.
      assert.ok(register(second), 'The last slot must remain reusable');
    }
    gc({ type: 'minor' });
  }

  const handle = extension.start({
    name: 'token-lifetime',
    samplingIntervalMicroseconds: 1_000,
  });
  try {
    gc();
    useSecondSlot();

    resume(function resumedFirstSlot() {
      work();
    });
    const index = resume(() => Number(storage.getStore()));
    for (const invalid of [Object(index), Object(-1), Object(65_536)]) {
      storage.run(invalid, function unregisteredToken() {
        work();
      });
    }
    resume = undefined;
    await setImmediate();
    gc();

    const replacement = register(second);
    assert.ok(replacement);
    storage.run(replacement, function reusedSlot() {
      assert.ok(register(first), 'GC must free the saved frame’s slot');
      work();
    });

    const profile = extension.stop(handle);
    assert.ok(profile);
    assertFunctionSamples(profile.stacktraces, 'secondSlotWork', second);
    assertFunctionSamples(profile.stacktraces, 'resumedFirstSlot', first);
    assertFunctionSamples(profile.stacktraces, 'unregisteredToken');
    assertFunctionSamples(profile.stacktraces, 'reusedSlot', second);
  } finally {
    reserved.length = 0;
    extension.stop(handle);
    extension.clearContextStorage(storage);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
