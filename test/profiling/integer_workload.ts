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

const batchSize = 64 * 1024;
// The minimum supported Node 22 release only exposes process-wide CPU time.
const { threadCpuUsage } = process as NodeJS.Process & {
  threadCpuUsage?: typeof process.cpuUsage;
};
const cpuUsage = threadCpuUsage ?? process.cpuUsage;

function cpuMicroseconds() {
  const { user, system } = cpuUsage();
  return user + system;
}

function stepIntegerWork(value: number, iterations: number) {
  for (let i = 0; i < iterations; i++) {
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
  }
  return value;
}

export function runForCpuTime(milliseconds: number, work: () => void) {
  const deadline = cpuMicroseconds() + milliseconds * 1_000;
  do {
    work();
  } while (cpuMicroseconds() < deadline);
}

let samplingChecksum = 1;
export function spinForSampling(milliseconds: number) {
  // Time spent off CPU must leave work for the sampler to see after resuming.
  runForCpuTime(milliseconds, () => {
    samplingChecksum = stepIntegerWork(samplingChecksum, batchSize);
  });
}

// Calibrate before profiling starts: correlation workloads should not trigger
// GC through repeated clock calls. Dedicated fixtures cover GC behavior.
export function calibrateIntegerWork(targetMilliseconds: number): () => number {
  const maxIterations = 64 * 1024 * 1024;
  let iterations = batchSize;
  let checksum = 1;

  function integerWork() {
    // Preserve the result across calls so the arithmetic remains live.
    checksum = stepIntegerWork(checksum, iterations);
    return checksum;
  }

  for (let warmup = 0; warmup < 4; warmup++) integerWork();
  for (let attempt = 0; attempt < 8; attempt++) {
    const start = cpuMicroseconds();
    integerWork();
    const elapsed = (cpuMicroseconds() - start) / 1_000;
    if (Math.abs(elapsed - targetMilliseconds) <= targetMilliseconds * 0.1)
      break;
    const estimate = Math.round(
      (iterations * targetMilliseconds) / Math.max(elapsed, 0.1)
    );
    const next = Math.min(
      maxIterations,
      iterations * 8,
      Math.max(1024, estimate)
    );
    if (next === iterations) break;
    iterations = next;
  }
  // Warm the final iteration count as well if the last calibration adjusted it.
  integerWork();

  // This measured loop uses only fixed-count integer operations: no clocks,
  // timers, or other APIs execute while a profiling context is active.
  return integerWork;
}
