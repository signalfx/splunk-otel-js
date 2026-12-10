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

import { context, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { strict as assert } from 'node:assert';
import { setImmediate } from 'node:timers/promises';

export async function sampleAsyncAttachment(work: () => void) {
  const baggage = propagation.setBaggage(
    ROOT_CONTEXT,
    propagation.createBaggage({ request: { value: 'child' } })
  );
  const span = trace
    .getTracer('attachment-test')
    .startSpan('child', undefined, baggage);
  const child = trace.setSpan(baggage, span);
  try {
    const finished = context.with(baggage, async () => {
      const attachment = context.attach(child);
      try {
        await setImmediate();
        assert.strictEqual(context.active(), child);
        (function attachedChildWork() {
          work();
        })();
      } finally {
        attachment.dispose();
      }
      assert.strictEqual(context.active(), baggage);
    });

    assert.strictEqual(context.active(), ROOT_CONTEXT);
    (function callerWhileChildPending() {
      work();
    })();
    await finished;
    assert.strictEqual(context.active(), ROOT_CONTEXT);
    (function callerAfterChildDisposal() {
      work();
    })();
  } finally {
    span.end();
  }
  return span.spanContext();
}
