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
  declare private scanTimer: ReturnType<typeof setTimeout> | null;
  declare private scanInterval: ReturnType<typeof setInterval> | null;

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
    this.scanTimer ??= null;
    this.scanInterval ??= null;
  }

  protected init() {
    return [];
  }

  enable(): void {
    const interval = this._config.dependencyScanInterval!;
    const delaySeconds = this._config.initialDelaySeconds!;

    this.scanTimer = setTimeout(() => {
      void this.scan();
      this.scanInterval = setInterval(() => {
        void this.scan();
      }, interval);
      // Unref so these timers won't keep the process hung
      this.scanInterval.unref();
    }, delaySeconds * 1000);
    this.scanTimer.unref();
  }

  disable(): void {
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.scanInterval !== null) {
      clearInterval(this.scanInterval);
      this.scanInterval = null;
    }
  }

  private async scan(): Promise<void> {
    const [listFromPackageJsons, listFromLocks] = await Promise.all([
      parsePackageJsons(this._diag),
      parseLockFiles(),
    ]);

    const finalPackages = setResolver(listFromPackageJsons, listFromLocks);
    const sbom = Array.from(
      finalPackages,
      ([, value]) => JSON.parse(value) as SbomMetadata
    );

    if (this._config.runtimePackagesOnly) {
      sbom.splice(0, sbom.length, ...sbom.filter((item) => item.loaded));
    }

    if (this._config.noSelfReport) {
      const distroRoot = await realpath(join(__dirname, '..', '..'));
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
