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

// Calibrate before profiling starts: correlation workloads should not trigger
// GC through repeated clock calls. Dedicated fixtures cover GC behavior.
export function calibrateIntegerWork(targetMilliseconds: number): () => number {
  const maxIterations = 64 * 1024 * 1024;
  let iterations = 64 * 1024;
  let checksum = 1;

  function integerWork() {
    let value = checksum;
    for (let i = 0; i < iterations; i++) {
      value ^= value << 13;
      value ^= value >>> 17;
      value ^= value << 5;
    }
    // Preserve the result across calls so the arithmetic remains live.
    checksum = value;
    return value;
  }

  for (let warmup = 0; warmup < 4; warmup++) integerWork();
  for (let attempt = 0; attempt < 8; attempt++) {
    const start = performance.now();
    integerWork();
    const elapsed = performance.now() - start;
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
