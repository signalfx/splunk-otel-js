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
import { pbkdf2 } from 'node:crypto';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import type { SigprofProfilingContextManager } from '../../../src/profiling/SigprofProfilingContextManager';
import type { SignalSamplingExtension } from '../../../src/profiling/types';
import { assertFunctionSamples } from '../signal_sampling_assertions';

type WorkerMessage =
  | { type: 'ready' | 'started' }
  | { type: 'completed'; samples: number; workerFrame: boolean };

async function workerMain() {
  // Workers use only Node's inspector. Our addon is not context-aware and must
  // never be loaded into a Worker isolate by this fixture.
  const { Session } = await import('node:inspector/promises');
  const session = new Session();
  session.connect();
  const port = parentPort;
  assert.ok(port);
  port.postMessage({ type: 'ready' });
  await new Promise<void>((resolve) => port.once('message', resolve));
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: 1000 });
    await session.post('Profiler.start');
    port.postMessage({ type: 'started' });
    (function workerOnlyCpuWork() {
      const end = performance.now() + 500;
      while (performance.now() < end) {}
    })();
    const { profile } = await session.post('Profiler.stop');
    port.postMessage({
      type: 'completed',
      samples: profile.samples?.length ?? 0,
      workerFrame: profile.nodes.some(
        ({ callFrame }) => callFrame.functionName === 'workerOnlyCpuWork'
      ),
    });
  } finally {
    session.disconnect();
    port.close();
  }
}

function startWorker() {
  const worker = new Worker(__filename, {
    execArgv: ['--require', require.resolve('ts-node/register/transpile-only')],
  });
  const messages = new Map<WorkerMessage['type'], WorkerMessage>();
  const pending = new Map<
    WorkerMessage['type'],
    {
      resolve: (message: WorkerMessage) => void;
      reject: (error: Error) => void;
    }
  >();
  let failure: Error | undefined;
  worker.on('message', (message: WorkerMessage) => {
    messages.set(message.type, message);
    pending.get(message.type)?.resolve(message);
    pending.delete(message.type);
  });
  function rejectPending(error: Error) {
    failure ??= error;
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  }
  worker.on('error', rejectPending);
  const exited = new Promise<number>((resolve) => {
    worker.once('exit', (code) => {
      rejectPending(
        new Error(
          `Worker exited with code ${code} before reporting the requested profiler stage`
        )
      );
      resolve(code);
    });
  });
  return {
    worker,
    exited,
    waitFor(type: WorkerMessage['type']) {
      const message = messages.get(type);
      if (message) return Promise.resolve(message);
      if (failure) return Promise.reject(failure);
      return new Promise<WorkerMessage>((resolve, reject) =>
        pending.set(type, { resolve, reject })
      );
    },
  };
}

async function main() {
  const workers: ReturnType<typeof startWorker>[] = [];
  let manager: SigprofProfilingContextManager | undefined;
  let extension: SignalSamplingExtension | undefined;
  let handle: number | undefined;
  try {
    const beforeLoad = startWorker();
    workers.push(beforeLoad);
    await Promise.all([
      beforeLoad.waitFor('ready'),
      // Initialize libuv's thread pool before dlopening the addon as well.
      new Promise<void>((resolve, reject) => {
        pbkdf2('password', 'salt', 1000, 16, 'sha256', (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
    ]);

    extension = require('../../../src/native_ext')
      .signalSampling as SignalSamplingExtension;
    assert.equal(extension.isSupported(), true);
    const { ROOT_CONTEXT, trace } = await import('@opentelemetry/api');
    const { SigprofProfilingContextManager } =
      await import('../../../src/profiling/SigprofProfilingContextManager');
    manager = new SigprofProfilingContextManager().enable();
    const expected = {
      traceId: '1234567890abcdef1234567890abcdef',
      spanId: 'abcdef0123456789',
      traceFlags: 1,
    };
    const traced = trace.setSpanContext(ROOT_CONTEXT, expected);
    handle = extension.start({
      name: 'signal-existing-threads',
      samplingIntervalMicroseconds: 1000,
    });

    const afterLoad = startWorker();
    workers.push(afterLoad);
    await afterLoad.waitFor('ready');
    for (const worker of workers) {
      worker.worker.postMessage('start');
      await worker.waitFor('started');
      manager.with(traced, function mainThreadCpuWork() {
        const end = performance.now() + 250;
        while (performance.now() < end) {}
      });
      const report = await worker.waitFor('completed');
      assert.ok(report.type === 'completed');
      assert.ok(
        report.samples >= 5,
        'The Worker profiler must receive real CPU samples'
      );
      assert.ok(
        report.workerFrame,
        'The Worker profile must contain its own CPU work'
      );
      assert.equal(await worker.exited, 0, 'The Worker must exit cleanly');
    }

    const profile = extension.stop(handle);
    handle = undefined;
    assert.ok(profile);
    assertFunctionSamples(profile.stacktraces, 'mainThreadCpuWork', expected);
    assert.ok(
      !profile.stacktraces.some(({ stacktrace }) =>
        stacktrace.some((frame) => frame[1] === 'workerOnlyCpuWork')
      ),
      'Worker frames must not enter the main-isolate profile'
    );
    console.log(
      'signal sampling forwarded profiler signals across existing and new threads'
    );
  } finally {
    if (handle !== undefined) extension?.stop(handle);
    manager?.disable();
    await Promise.allSettled(workers.map(({ worker }) => worker.terminate()));
  }
}

(isMainThread ? main() : workerMain()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
