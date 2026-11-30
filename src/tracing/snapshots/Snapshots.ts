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
import { Resource } from '@opentelemetry/resources';
import { ensureProfilingContextManager, noopExtension } from '../../profiling';
import { logProfilingError } from '../../profiling/diagnostics';
import { getConfigBoolean, getConfigNumber } from '../../configuration';
import { SnapshotSpanProcessor } from './SnapshotSpanProcessor';
import type { SnapshotPropagator } from './SnapshotPropagator';
import type { ProfilingExtension } from '../../profiling/types';
import { OtlpHttpProfilingExporter } from '../../profiling/OtlpHttpProfilingExporter';
import { recordEffectiveState } from '../../opamp/effective-state';

export interface StartSnapshotProfilingOptions {
  serviceName: string;
  endpoint: string;
  resource: Resource;
  samplingIntervalMs?: number;
  collectionIntervalMs?: number;
  // Whether the profiler starts active. Defaults to true. The remote-config
  // path pre-registers an inactive profiler so it can be toggled on later
  // (tracer-provider span processors are immutable after construction).
  active?: boolean;
}

type SnapshotProfilingOptions = Required<StartSnapshotProfilingOptions>;

// After the last snapshot has ended, keep the profiler running to avoid cold starts.
const LINGER_PERIOD_MS = 60_000;

// Fixed native profiler name for the snapshot profiler. The native registry is
// keyed by name and append-only, so this must stay stable across an SDK
// stop/start cycle (see getOrCreateCpuProfiler, which reuses it).
const SNAPSHOT_PROFILER_NAME = 'splunk-snapshot-profiler';

function nativeSnapshotOptions(
  samplingIntervalMs: number,
  collectionIntervalMs: number
) {
  const samplingIntervalMicroseconds = samplingIntervalMs * 1_000;
  return {
    name: SNAPSHOT_PROFILER_NAME,
    samplingIntervalMicroseconds,
    collectionIntervalMs,
    maxSampleCutoffDelayMicroseconds: samplingIntervalMicroseconds / 2,
    recordDebugInfo: false,
    onlyFilteredStacktraces: true,
  };
}

export class SnapshotProfiler {
  processor: SnapshotSpanProcessor;
  readonly profilerHandle: number;
  // Number of local snapshot roots across all traces.
  activeSnapshots: number = 0;
  private readonly _activeRootsPerTrace = new Map<string, number>();
  // When false the profiler is registered but emits nothing: snapshots are not
  // begun and the collection loop does not run. Toggled at runtime by remote
  // config (the span processor is immutable once the tracer provider is built,
  // so we gate behaviour here instead of registering/unregistering it).
  active: boolean;

  collectionLoop: NodeJS.Timeout;
  stopTimeout: NodeJS.Timeout | undefined;
  readonly exporter: OtlpHttpProfilingExporter;
  private _samplingIntervalMs: number;
  private readonly _collectionIntervalMs: number;
  private _beginErrorLogged = false;

  constructor(
    options: SnapshotProfilingOptions,
    readonly extension: ProfilingExtension = ensureProfilingContextManager() ??
      noopExtension()
  ) {
    this.active = options.active;
    this._samplingIntervalMs = options.samplingIntervalMs;
    this._collectionIntervalMs = options.collectionIntervalMs;
    // The exporter validates the endpoint here and loads its OTLP transport
    // on the first send, after tracing has started.
    this.exporter = new OtlpHttpProfilingExporter({
      endpoint: options.endpoint,
      resource: options.resource,
      instrumentationSource: 'snapshot',
    });

    this.processor = new SnapshotSpanProcessor({
      traceSnapshotBegin: (rawTraceId) => {
        if (!this.active) {
          return false;
        }
        // The native set compares binary IDs, so hex casing must share a count.
        const traceId = rawTraceId.toLowerCase();
        const rootCount = this._activeRootsPerTrace.get(traceId) ?? 0;
        if (
          rootCount === 0 &&
          !this.extension.addTraceIdFilter(this.profilerHandle, traceId)
        ) {
          return this._skipSnapshot('Unable to add the trace ID filter.');
        }
        try {
          if (this.extension.startCpuProfiler(this.profilerHandle)) {
            this._recordEffectiveSamplingInterval(this._samplingIntervalMs);
          }
        } catch (error) {
          if (rootCount === 0) this._removeFilter(traceId);
          return this._skipSnapshot(error);
        }
        this._beginErrorLogged = false;
        clearTimeout(this.stopTimeout);
        this.stopTimeout = undefined;
        this._activeRootsPerTrace.set(traceId, rootCount + 1);
        this.activeSnapshots += 1;
        return true;
      },
      traceSnapshotEnd: (rawTraceId) => {
        const traceId = rawTraceId.toLowerCase();
        const rootCount = this._activeRootsPerTrace.get(traceId);
        if (rootCount === undefined) return;

        this.activeSnapshots -= 1;
        if (rootCount > 1) {
          this._activeRootsPerTrace.set(traceId, rootCount - 1);
          return;
        }
        this._activeRootsPerTrace.delete(traceId);
        this._removeFilter(traceId);

        if (this.activeSnapshots === 0) {
          this.stopTimeout = setTimeout(() => {
            this.stopTimeout = undefined;
            void this._collectAndExport('stop');
          }, LINGER_PERIOD_MS);
          this.stopTimeout.unref();
        }
      },
    });

    // getOrCreateCpuProfiler (not a strict create) so a second SDK start/stop/
    // start cycle reuses the same-named native profiler the registry still
    // holds instead of allocating a duplicate.
    this.profilerHandle = this.extension.getOrCreateCpuProfiler(
      nativeSnapshotOptions(
        options.samplingIntervalMs,
        options.collectionIntervalMs
      )
    );
    if (!Number.isInteger(this.profilerHandle) || this.profilerHandle < 0) {
      throw new Error(
        'The native snapshot profiler returned an invalid handle.'
      );
    }

    this.collectionLoop = setInterval(() => {
      if (this.active) void this._collectAndExport('collect');
    }, options.collectionIntervalMs);
    this.collectionLoop.unref();
  }

  private _skipSnapshot(reason: unknown): false {
    if (!this._beginErrorLogged) {
      this._beginErrorLogged = true;
      logProfilingError('Unable to begin a trace snapshot.', reason);
    }
    return false;
  }

  private _removeFilter(traceId: string) {
    try {
      this.extension.removeTraceIdFilter(this.profilerHandle, traceId);
    } catch (error) {
      logProfilingError('Unable to remove the snapshot trace filter.', error);
    }
  }

  private _clearActiveSnapshots() {
    clearTimeout(this.stopTimeout);
    this.stopTimeout = undefined;
    // Late span ends must not release filters from the next session.
    this.processor.clearActiveSnapshots();
    for (const traceId of this._activeRootsPerTrace.keys()) {
      this._removeFilter(traceId);
    }
    this._activeRootsPerTrace.clear();
    this.activeSnapshots = 0;
  }

  private async _collectAndExport(action: 'collect' | 'stop') {
    try {
      const profile = this.extension[action](this.profilerHandle);
      if (profile) {
        this._recordEffectiveSamplingInterval(
          action === 'stop'
            ? this._samplingIntervalMs
            : profile.samplingIntervalMicroseconds / 1_000
        );
        if (profile.stacktraces.length > 0) await this.exporter.send(profile);
      }
    } catch (error) {
      logProfilingError(
        `Unable to ${action} and export the snapshot profile.`,
        error
      );
    }
  }

  async stop() {
    // Mark inactive first so any tracer still holding the begin/end closures
    // (e.g. an old provider after a start/stop/start cycle) trips the inactive
    // guard instead of calling the native profiler on a stopped handle.
    this.active = false;
    clearInterval(this.collectionLoop);
    this._clearActiveSnapshots();

    await this._collectAndExport('stop');
  }

  // Turns snapshot collection on or off at runtime without touching the
  // (immutable) span processor registration. Turning off stops the native
  // profiler and drains any pending samples; turning on lets the next sampled
  // trace begin a snapshot again.
  setActive(active: boolean) {
    if (this.active === active) {
      return;
    }

    this.active = active;

    if (!active) {
      this._clearActiveSnapshots();
      // Export the final in-flight profile rather than dropping it (mirrors
      // stop()); fire-and-forget since setActive is synchronous.
      void this._collectAndExport('stop');
    }
  }

  get effectiveSamplingIntervalMs(): number | undefined {
    const micros = this.extension.getSamplingIntervalMicroseconds?.(
      this.profilerHandle
    );
    return micros === undefined ? undefined : micros / 1_000;
  }

  private _recordEffectiveSamplingInterval(fallbackMs?: number) {
    if (profiler !== this) return;
    const interval = this.effectiveSamplingIntervalMs ?? fallbackMs;
    if (interval !== undefined && Number.isFinite(interval)) {
      recordEffectiveState({ snapshotSamplingInterval: interval });
    }
  }

  setSamplingInterval(samplingIntervalMs: number) {
    if (this._samplingIntervalMs === samplingIntervalMs) {
      return;
    }

    this.extension.getOrCreateCpuProfiler(
      nativeSnapshotOptions(samplingIntervalMs, this._collectionIntervalMs)
    );
    this._samplingIntervalMs = samplingIntervalMs;
    // Older addons only expose the actual recording interval at collection.
    const idle = this.activeSnapshots === 0 && this.stopTimeout === undefined;
    this._recordEffectiveSamplingInterval(
      idle ? samplingIntervalMs : undefined
    );
  }
}

let profiler: SnapshotProfiler | undefined;
let snapshotPropagator: SnapshotPropagator | undefined;

export function startSnapshotProfiling(options: StartSnapshotProfilingOptions) {
  const samplingIntervalMs =
    options.samplingIntervalMs ??
    getConfigNumber(
      [
        'SPLUNK_SNAPSHOT_SAMPLING_INTERVAL',
        'SPLUNK_SNAPSHOT_PROFILER_SAMPLING_INTERVAL',
      ],
      1
    );
  const collectionIntervalMs =
    options.collectionIntervalMs ??
    getConfigNumber('SPLUNK_CPU_PROFILER_COLLECTION_INTERVAL', 30_000);

  const active = options.active ?? true;

  const extension = ensureProfilingContextManager();
  if (extension) {
    try {
      profiler = new SnapshotProfiler(
        {
          ...options,
          samplingIntervalMs,
          collectionIntervalMs,
          active,
        },
        extension
      );
    } catch (error) {
      logProfilingError('Unable to initialize snapshot profiling.', error);
    }
  }

  recordEffectiveState({
    snapshotProfilerEnabled: isSnapshotProfilingActive(),
    snapshotSamplingInterval:
      profiler?.effectiveSamplingIntervalMs ?? samplingIntervalMs,
  });
}

// Toggles the pre-registered snapshot profiler at runtime (remote config), and
// optionally reconfigures its sampling interval. Returns whether the profiler
// is actually active afterwards: false when no profiler was registered or the
// native extension is unavailable.
export function setSnapshotProfilingActive(
  active: boolean,
  samplingIntervalMs?: number
): boolean {
  if (!profiler) {
    return false;
  }

  // Configure the interval before enabling the next snapshot.
  if (typeof samplingIntervalMs === 'number' && samplingIntervalMs > 0) {
    profiler.setSamplingInterval(samplingIntervalMs);
  }

  profiler.setActive(active);

  recordEffectiveState({ snapshotProfilerEnabled: active });
  return active;
}

export function registerSnapshotPropagator(p: SnapshotPropagator) {
  snapshotPropagator = p;
  recordEffectiveState({ snapshotSelectionProbability: p.selectionRate });
}

export function unregisterSnapshotPropagator() {
  snapshotPropagator = undefined;
}

export function setSnapshotSelectionProbability(
  probability: number | undefined
): boolean {
  if (!snapshotPropagator) {
    return false;
  }

  snapshotPropagator.setSelectionRate(probability);
  recordEffectiveState({
    snapshotSelectionProbability: snapshotPropagator.selectionRate,
  });
  return true;
}

export async function stopSnapshotProfiling() {
  if (!profiler) {
    return;
  }

  const current = profiler;
  // Drop the singleton before awaiting so a concurrent start() does not adopt a
  // half-stopped profiler, and a subsequent start() registers a fresh one.
  profiler = undefined;
  await current.stop();
}

export function isSnapshotProfilingEnabled() {
  return getConfigBoolean('SPLUNK_SNAPSHOT_PROFILER_ENABLED', false);
}

// Whether the registered snapshot profiler is currently collecting. The
// SnapshotPropagator consults this so a profiler that is registered but dormant
// (pre-registered inactive for remote config, callgraphs not yet enabled) does
// not write/propagate snapshot-volume baggage and thereby dictate distributed
// snapshot selection for downstream services that are active.
export function isSnapshotProfilingActive(): boolean {
  return profiler?.active ?? false;
}

export function snapshotSpanProcessor(): SnapshotSpanProcessor | undefined {
  return profiler?.processor;
}

export function snapshotProfiler(): SnapshotProfiler | undefined {
  return profiler;
}
