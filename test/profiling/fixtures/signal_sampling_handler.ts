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

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { constants } from 'node:os';
import { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type { SignalSamplingExtension } from '../../../src/profiling/types';

const extension: SignalSamplingExtension =
  require('../../../src/native_ext').signalSampling;
const options = { name: 'handler', samplingIntervalMicroseconds: 10_000_000 };
const listener = () => {};
const darwinProbe:
  | {
      sigprofDisposition(): 'default' | 'ignored' | 'handler';
      withPendingSigprof(callback: () => void): void;
    }
  | undefined =
  process.platform === 'darwin' ? require(process.argv[2]) : undefined;

function kernelHasHandler(): boolean {
  if (darwinProbe) return darwinProbe.sigprofDisposition() === 'handler';
  const status = readFileSync('/proc/self/status', 'utf8');
  const caught = /^SigCgt:\s*([0-9a-f]+)$/im.exec(status);
  assert.ok(caught);
  const mask = 1n << BigInt(constants.signals.SIGPROF - 1);
  return (BigInt('0x' + caught[1]) & mask) !== 0n;
}

async function expectDelivery() {
  assert.ok(kernelHasHandler(), 'The kernel lost the SIGPROF handler');
  // The application listener stays registered. Adding this observer cannot
  // reinstall libuv's handler and mask a broken native restoration.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SIGPROF was lost')), 2000);
    process.once('SIGPROF', () => {
      clearTimeout(timer);
      resolve();
    });
    process.kill(process.pid, 'SIGPROF');
  });
}

async function verifyLastStop() {
  const first = extension.start(options);
  const peer = extension.start({ ...options, name: 'peer' });
  process.on('SIGPROF', listener);
  assert.ok(extension.stop(peer));
  // Restarting the peer encounters libuv's handler and rolls back its V8 sampler.
  assert.throws(
    () => extension.startCpuProfiler(peer),
    /unable to chain V8's SIGPROF handler/
  );
  assert.ok(extension.stop(first));
  await expectDelivery();

  // V8 saved the application handler at startup. The application removes it
  // while the profiler is running, so stopping must leave SIGPROF unhandled.
  assert.ok(extension.startCpuProfiler(first));
  process.off('SIGPROF', listener);
  assert.equal(kernelHasHandler(), false);
  assert.ok(extension.stop(first));
  assert.equal(kernelHasHandler(), false, 'A removed handler was reinstalled');
}

async function verifyCollection() {
  // A periodic collection stops and restarts V8 inside the same native call.
  const handle = extension.start(options);
  process.on('SIGPROF', listener);
  assert.ok(extension.collect(handle));
  await expectDelivery();
  assert.ok(extension.stop(handle));
  await expectDelivery();

  // With no listener, the restarted sampler must still catch its own ticks.
  assert.ok(extension.startCpuProfiler(handle));
  process.off('SIGPROF', listener);
  assert.ok(extension.collect(handle));
  assert.ok(kernelHasHandler());
  assert.ok(extension.stop(handle));
  assert.equal(kernelHasHandler(), false);
}

async function verifyInspectorStoppedFirst() {
  // The inspector can be the first V8 sampler and our profiler the last.
  // V8 privately saved libuv's action before our addon started sampling.
  process.on('SIGPROF', listener);
  const inspector = new Session();
  inspector.connect();
  try {
    await inspector.post('Profiler.enable');
    await inspector.post('Profiler.setSamplingInterval', {
      interval: 10_000_000,
    });
    await inspector.post('Profiler.start');
    const handle = extension.start(options);
    await inspector.post('Profiler.stop');
    process.off('SIGPROF', listener);
    assert.ok(extension.stop(handle));
    assert.equal(
      kernelHasHandler(),
      false,
      'V8 restored the stale inspector-era handler'
    );
  } finally {
    inspector.disconnect();
  }
}

async function main() {
  const manager = new SigprofProfilingContextManager(extension);
  try {
    await verifyLastStop();
    await verifyCollection();
    await verifyInspectorStoppedFirst();
    if (darwinProbe) {
      const handle = extension.start(options);
      darwinProbe.withPendingSigprof(() => assert.ok(extension.stop(handle)));
      assert.equal(darwinProbe.sigprofDisposition(), 'default');
    }
  } finally {
    process.off('SIGPROF', listener);
    manager.disable();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
