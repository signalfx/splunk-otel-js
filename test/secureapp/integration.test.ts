import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { diag } from '@opentelemetry/api';
import type { DiagLogger } from '@opentelemetry/api';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { SecureAppInstrumentation } from '../../src/secureapp/instrumentation';
import type { SbomMetadata } from '../../src/secureapp/libraries/utils/metadata';

describe('Integration Tests', () => {
  test('should load main modules without errors', () => {
    assert.doesNotThrow(() => require('../../src/secureapp/utils/index'));
  });

  test('should export expected functions from utils', () => {
    const utils = require('../../src/secureapp/utils/index') as Record<
      string,
      unknown
    >;

    assert.equal(typeof utils.gzipAndBase64Encode, 'function');
  });

  test('should load libraries modules without errors', () => {
    assert.doesNotThrow(() =>
      require('../../src/secureapp/libraries/parsePackageJsons')
    );
    assert.doesNotThrow(() =>
      require('../../src/secureapp/libraries/parseLockFiles')
    );
  });

  test('should export expected functions from parsePackageJsons', () => {
    const { parsePackageJsons } =
      require('../../src/secureapp/libraries/parsePackageJsons') as {
        parsePackageJsons: (diag: DiagLogger) => Promise<Map<string, string>>;
      };
    assert.equal(typeof parsePackageJsons, 'function');
  });

  test('should export expected functions from parseLockFiles', () => {
    const { parseLockFiles } =
      require('../../src/secureapp/libraries/parseLockFiles') as {
        parseLockFiles: () => Promise<Map<string, string>>;
      };
    assert.equal(typeof parseLockFiles, 'function');
  });

  test('should parsePackageJsons return a Map', async () => {
    const { parsePackageJsons } =
      require('../../src/secureapp/libraries/parsePackageJsons') as {
        parsePackageJsons: (diag: DiagLogger) => Promise<Map<string, string>>;
      };
    const result = await parsePackageJsons(diag);
    assert.equal(result instanceof Map, true);
  });

  test('should parseLockFiles return a Map', async () => {
    const { parseLockFiles } =
      require('../../src/secureapp/libraries/parseLockFiles') as {
        parseLockFiles: () => Promise<Map<string, string>>;
      };
    const result = await parseLockFiles();
    assert.equal(result instanceof Map, true);
  });

  for (const noSelfReport of [false, true]) {
    test(`reports the distro according to noSelfReport=${noSelfReport}`, async (t) => {
      const exporter = new InMemoryLogRecordExporter();
      const provider = new LoggerProvider({
        processors: [new SimpleLogRecordProcessor({ exporter })],
      });
      t.after(() => provider.shutdown());

      const instrumentation = new SecureAppInstrumentation({
        enabled: false,
        noSelfReport,
      });
      instrumentation.setLoggerProvider(provider);
      await instrumentation['scan']();
      await provider.forceFlush();

      const [record] = exporter.getFinishedLogRecords();
      assert.equal(record.instrumentationScope.name, 'secureapp');
      assert.ok(typeof record.body === 'string');
      const compressed = Uint8Array.from(Buffer.from(record.body, 'base64'));
      const body = JSON.parse(gunzipSync(compressed).toString('utf8')) as {
        nodejs_report_component_vulnerability_list: SbomMetadata[];
      };
      assert.equal(
        body.nodejs_report_component_vulnerability_list.some(
          (component) => component.name === '@splunk/otel'
        ),
        !noSelfReport
      );
    });
  }
});
