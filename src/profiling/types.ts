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
import type { Resource } from '@opentelemetry/resources';
import type { ResourceFactory } from '../types';

export interface NativeProfilingOptions {
  name: string;
  samplingIntervalMicroseconds: number;
  /** Expected time between collections. */
  collectionIntervalMs?: number;
  maxSampleCutoffDelayMicroseconds?: number;
  recordDebugInfo?: boolean;
  // Stacktraces not matching a filter will be discarded.
  // If no filter is active, everything is discarded.
  onlyFilteredStacktraces?: boolean;
}

export interface ProfilingStacktrace {
  /** Timestamp of the sample (nanoseconds since Unix epoch). */
  timestamp: string;
  /** Treat the stack and its frames as read-only. */
  stacktrace: ProfilingStackFrame[];
  traceId?: Buffer;
  spanId?: Buffer;
}

export interface CpuProfile {
  /** Timestamp when profiling was started (nanoseconds since Unix epoch). */
  startTimeNanos: string;
  /** Sampling interval used for this recording. */
  samplingIntervalMicroseconds: number;
  stacktraces: ProfilingStacktrace[];

  profilerStartDuration: number;
  profilerStopDuration: number;
  profilerProcessingStepDuration: number;
  /**
   * `signal`: context records dropped when its SIGPROF buffer is full
   * `v8_interrupt`: stack samples dropped when it reaches its sample
   * count or byte limit.
   * `compatibility`: not used.
   */
  droppedSamples?: number;
  /**
   * V8 samples without a unique signal match, plus failed context registrations.
   */
  contextMisses?: number;
}

export interface ProfilingStackFrame extends Array<string | number> {
  /** filename */
  0: string;
  /** function name */
  1: string;
  /** line number */
  2: number;
  /** column number */
  3: number;
}

export interface HeapProfileNode {
  name: string;
  scriptName: string;
  lineNumber: number;
  parentId: number;
}

export interface AllocationSample {
  nodeId: number;
  size: number;
}

export interface HeapProfile {
  samples: AllocationSample[];
  treeMap: { [nodeId: string]: HeapProfileNode };
  timestamp: number;
  profilerCollectDuration: number;
  profilerProcessingStepDuration: number;
}

export interface ProfilingExtension {
  // Creates or reconfigures the named profiler without starting it. A running
  // profiler applies interval changes at the next collection boundary.
  getOrCreateCpuProfiler(options: NativeProfilingOptions): number;
  // Active interval while recording, configured interval when stopped.
  // An unknown handle returns undefined.
  getSamplingIntervalMicroseconds(handle: number): number | undefined;
  // Start the profiler, no-op if it is already running.
  startCpuProfiler(handle: number): boolean;
  /** Returns true if the filter was added or was already present on this handle. */
  addTraceIdFilter(handle: number, traceId: string): boolean;
  /** The caller supplies a valid OpenTelemetry trace ID. */
  removeTraceIdFilter(handle: number, traceId: string): void;
  // Creates and immediately starts the profiler.
  // Kept for backwards compat, can be refactored out.
  start(options: NativeProfilingOptions): number;
  stop(handle: number): CpuProfile | null;
  collect(handle: number): CpuProfile | null;
  enterContext(context: unknown, traceId: string, spanId: string): void;
  exitContext(context: unknown): void;
  startMemoryProfiling(options?: MemoryProfilingOptions): void;
  stopMemoryProfiling(): void;
  collectHeapProfile(): HeapProfile | null;
}

export interface ContextSamplingExtension extends ProfilingExtension {
  /** Number of samples in the current window, or undefined for an inactive handle. */
  getSampleCount(handle: number): number | undefined;
  /** Registers the AsyncLocalStorage instance containing private sampling tokens. */
  setContextStorage(storage: object): void;
}

export interface SignalSamplingExtension extends ProfilingExtension {
  /** Whether this build supports signal sampling on its Node/V8 runtime. */
  isSupported(): boolean;
  /** Reads the current window's drop count, or undefined for an inactive handle. */
  getDroppedSamples(handle: number): number | undefined;
  /** Registers the AsyncLocalStorage instance containing private sampling tokens. */
  setContextStorage(storage: object): void;
  /** Clears registration only if this storage is still the registered instance. */
  clearContextStorage(storage: object): void;
  /**
   * Returns an opaque object that owns its SIGPROF slot for as long as it is reachable,
   * or `0` on a type/length mismatch or full registry.
   * Callers must validate IDs with `isSpanContextValid`.
   */
  registerContext(context: object, traceId: string, spanId: string): object | 0;
}

export type ProfilingExporterFactory = (
  options: ProfilingOptions
) => ProfilingExporter[];

export interface MemoryProfilingOptions {
  maxStackDepth?: number;
  sampleIntervalBytes?: number;
}

export interface ProfilingOptions {
  endpoint: string;
  serviceName: string;
  // Profiling-specific configuration options:
  callstackInterval: number;
  collectionDuration: number;
  resource: Resource;
  exporterFactory: ProfilingExporterFactory;
  memoryProfilingEnabled: boolean;
  memoryProfilingOptions?: MemoryProfilingOptions;
}

export type StartProfilingOptions = Partial<
  Omit<ProfilingOptions, 'resource'>
> & {
  resourceFactory?: ResourceFactory;
};

export interface ProfilingExporter {
  send(profile: CpuProfile): Promise<void>;
  sendHeapProfile(profile: HeapProfile): Promise<void>;
}
