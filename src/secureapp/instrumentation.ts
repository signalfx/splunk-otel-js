import { SeverityNumber } from '@opentelemetry/api';
import type { AnyValue } from '@opentelemetry/api';
import { InstrumentationBase } from '@opentelemetry/instrumentation';
import type { InstrumentationConfig } from '@opentelemetry/instrumentation';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  ATTR_PROCESS_EXECUTABLE_NAME,
  ATTR_PROCESS_PID,
  ATTR_PROCESS_RUNTIME_NAME,
  ATTR_PROCESS_RUNTIME_VERSION,
} from './semconv';
import { gzipAndBase64Encode } from './utils';
import { parseLockFiles } from './libraries/parseLockFiles';
import { parsePackageJsons } from './libraries/parsePackageJsons';
import { createScanFileOperations } from './libraries/scanFileOperations';
import { setResolver } from './libraries/utils';
import type { SbomMetadata } from './libraries/utils/metadata';

interface SecureAppReport {
  id: string;
  report_runtime_vulnerability_map: Record<string, string>;
  epoch_msec: number;
  nodejs_report_component_vulnerability_list: SbomMetadata[];
  nodejs_report_component_vulnerability_length: number;
}

interface SecureAppInstrumentationConfig extends InstrumentationConfig {
  /**
   * Dependency scan interval in milliseconds
   */
  dependencyScanInterval?: number;

  /**
   * Development mode (outputs JSON instead of Base64-encoded gzipped data)
   */
  dev?: boolean;

  /**
   * Initial delay before first scan in seconds
   */
  initialDelaySeconds?: number;

  /**
   * Exclude agent's own dependencies from SBOM
   */
  noSelfReport?: boolean;

  /**
   * Only report runtime-loaded packages
   */
  runtimePackagesOnly?: boolean;
}

class SecureAppInstrumentation extends InstrumentationBase<SecureAppInstrumentationConfig> {
  // declare avoids emitting a class field initializer, which would overwrite
  // values set by enable() when the base class constructor calls it before
  // subclass field initializers run.
  declare private scanTimer: ReturnType<typeof setTimeout> | undefined;
  declare private scanController: AbortController | undefined;
  declare private scheduledScan: Promise<void> | undefined;

  constructor(config: SecureAppInstrumentationConfig = {}) {
    // Routing is currently based on instrumentation_scope.name == "secureapp"
    // https://help.splunk.com/en/splunk-observability-cloud/monitor-application-security/set-up-secure-application/alternate-deployment-options
    super('secureapp', '0.5.0', {
      dependencyScanInterval: 24 * 60 * 60 * 1000,
      dev: false,
      initialDelaySeconds: 60,
      noSelfReport: false,
      runtimePackagesOnly: true,
      ...config,
    });
  }

  protected init() {
    return [];
  }

  enable(): void {
    if (this.scanController) return;
    this.scanController = new AbortController();
    this.scheduleScan(
      this._config.initialDelaySeconds! * 1000,
      this.scanController.signal
    );
  }

  disable(): void {
    this.scanController?.abort();
    this.scanController = undefined;
    clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
  }

  private scheduleScan(delay: number, signal: AbortSignal): void {
    this.scanTimer = setTimeout(() => {
      this.scheduledScan = this.runScheduledScan(signal, this.scheduledScan);
    }, delay).unref();
  }

  private async runScheduledScan(
    signal: AbortSignal,
    previousScan?: Promise<void>
  ): Promise<void> {
    // A scan from before disable() may still be waiting on a filesystem operation.
    await previousScan;
    if (signal.aborted) return;

    try {
      await this.scan(signal);
    } catch (error) {
      if (!signal.aborted)
        this._diag.warn('SecureApp dependency scan failed', error);
    }

    if (!signal.aborted) {
      this.scheduleScan(this._config.dependencyScanInterval!, signal);
    }
  }

  private async scan(signal?: AbortSignal): Promise<void> {
    const files = createScanFileOperations(signal);
    const listFromPackageJsons = await parsePackageJsons(this._diag, files);
    const listFromLocks = await parseLockFiles(files);

    const finalPackages = setResolver(listFromPackageJsons, listFromLocks);
    const sbom = Array.from(
      finalPackages,
      ([, value]) => JSON.parse(value) as SbomMetadata
    );

    if (this._config.runtimePackagesOnly) {
      sbom.splice(0, sbom.length, ...sbom.filter((item) => item.loaded));
    }

    if (this._config.noSelfReport) {
      const distroRoot = await files.run(() =>
        realpath(join(__dirname, '..', '..'))
      );
      const distroDependencies = join(distroRoot, 'node_modules') + sep;
      sbom.splice(
        0,
        sbom.length,
        ...sbom.filter(
          (item) =>
            item.location !== distroRoot &&
            !item.location.startsWith(distroDependencies)
        )
      );
    }

    const body: SecureAppReport = {
      id: randomUUID(),
      report_runtime_vulnerability_map: {
        [ATTR_PROCESS_PID]: process.pid.toString(),
        [ATTR_PROCESS_EXECUTABLE_NAME]: process.title || '',
        [ATTR_PROCESS_RUNTIME_VERSION]: process.versions.node,
        [ATTR_PROCESS_RUNTIME_NAME]: 'nodejs',
      },
      epoch_msec: Date.now(),
      nodejs_report_component_vulnerability_list: sbom,
      nodejs_report_component_vulnerability_length: sbom.length,
    };

    this._diag.info('CSA completed exporting SecureApp events to Splunk');
    this._diag.info(`${sbom.length} packages identified`);

    const encodedBody = await gzipAndBase64Encode(JSON.stringify(body));
    signal?.throwIfAborted();

    this.logger.emit({
      severityNumber: SeverityNumber.INFO,
      severityText: 'INFO',
      body: this._config.dev ? (body as unknown as AnyValue) : encodedBody,
      attributes: { 'event.name': 'com.cisco.secureapp.report.v1' },
    });
  }
}

export { SecureAppInstrumentation };
export type { SecureAppInstrumentationConfig };
