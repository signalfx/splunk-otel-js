import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { SecureAppInstrumentation } from '../../src/secureapp/instrumentation';
import { createScanFileOperations } from '../../src/secureapp/libraries/scanFileOperations';

test('pauses before submitting the next batch of scan operations', async () => {
  const files = createScanFileOperations();
  let operations = 0;
  const operation = () => ++operations;

  for (let i = 0; i < 8; i++) {
    await files.run(operation);
  }
  const next = files.run(operation);
  assert.equal(operations, 8);
  await next;
  assert.equal(operations, 9);
});

test('cancels the next batch when the scan stops during a pause', async () => {
  const controller = new AbortController();
  const files = createScanFileOperations(controller.signal);
  const operation = () => {};
  for (let i = 0; i < 8; i++) {
    await files.run(operation);
  }

  const next = files.run(() => assert.fail('Cancelled operation ran'));
  controller.abort();
  await assert.rejects(next, { name: 'AbortError' });
});

test('waits for each scan to finish and aborts the active scan on disable', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const instrumentation = new SecureAppInstrumentation({
    enabled: false,
    initialDelaySeconds: 0,
    dependencyScanInterval: 10,
  });
  t.after(() => instrumentation.disable());

  let finishScan: () => void = () => assert.fail('No scheduled scan started');
  const scan = t.mock.fn(
    (_signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        finishScan = resolve;
      })
  );
  instrumentation['scan'] = scan;

  instrumentation.enable();
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(scan.mock.callCount(), 1);

  t.mock.timers.tick(100);
  assert.equal(scan.mock.callCount(), 1);

  finishScan();
  await instrumentation['scheduledScan'];
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(scan.mock.callCount(), 2);

  instrumentation.disable();
  assert.equal(scan.mock.calls[1].arguments[0]?.aborted, true);
  finishScan();
  await instrumentation['scheduledScan'];
  t.mock.timers.tick(100);
  assert.equal(scan.mock.callCount(), 2);
});
