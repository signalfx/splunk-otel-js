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

import { strict as assert } from 'assert';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from 'node:test';
import { satisfies } from 'semver';
import * as tracing from '../src/tracing';
import { stop } from '../src';
import { hasDeclarativeConfig, resetConfiguration } from '../src/configuration';
import { withConfigFile } from './configuration/utils';
import { cleanEnvironment } from './utils';

describe('instrumentation', () => {
  let startTracingMock;

  beforeEach(() => {
    delete require.cache[require.resolve('../src/instrument')];
    cleanEnvironment();
    startTracingMock = mock.method(tracing, 'startTracing', () => {});
  });

  afterEach(async () => {
    await stop();
    resetConfiguration();
    startTracingMock.mock.restore();
  });

  it('importing auto calls startTracing', () => {
    require('../src/instrument');
    assert.strictEqual(startTracingMock.mock.callCount(), 1);
  });

  it('calls startTracing when SPLUNK_AUTOINSTRUMENT_PACKAGE_NAMES contains a matching package name', () => {
    process.env.SPLUNK_AUTOINSTRUMENT_PACKAGE_NAMES = '@splunk/otel,foo';
    require('../src/instrument');
    assert.equal(startTracingMock.mock.callCount(), 1);
  });

  it('does not call startTracing when SPLUNK_AUTOINSTRUMENT_PACKAGE_NAMES does not contain a matching package name', () => {
    process.env.SPLUNK_AUTOINSTRUMENT_PACKAGE_NAMES = 'foo,@splunk/zotel';
    assert.equal(require('../src/instrument').started, false);
    assert.equal(startTracingMock.mock.callCount(), 0);
  });

  it('uses the package filter in the file when auto-instrumentation starts', () => {
    process.env.SPLUNK_AUTOINSTRUMENT_PACKAGE_NAMES = 'unrelated-package';
    withConfigFile(
      `file_format: "1.2"
tracer_provider: {processors: [{simple: {exporter: {console: null}}}]}
distribution: {splunk: {package_name_filter: ["@splunk/otel"]}}
`,
      (path) => {
        process.env.OTEL_CONFIG_FILE = path;
        require('../src/instrument');
      }
    );
    assert.equal(startTracingMock.mock.callCount(), 1);
  });

  it('skips packages excluded by the file before installing configuration', () => {
    process.env.SPLUNK_AUTOINSTRUMENT_PACKAGE_NAMES = '@splunk/otel';
    withConfigFile(
      `file_format: "1.2"
tracer_provider: {processors: [{simple: {exporter: {console: null}}}]}
distribution: {splunk: {package_name_filter: []}}
`,
      (path) => {
        process.env.OTEL_CONFIG_FILE = path;
        require('../src/instrument');
      }
    );
    assert.equal(hasDeclarativeConfig(), false);
    assert.equal(startTracingMock.mock.callCount(), 0);
  });
});

describe('package entry points', () => {
  const supportsEsm = satisfies(
    process.versions.node,
    '^22.22.3 || ^24.11.1 || >=25.1.0'
  );
  const esmEntry = '@splunk/otel/instrument.js';
  let cwd: string;

  before(() => {
    cleanEnvironment();
    // Exercise the published entry points even when the SDK has not been compiled.
    cwd = mkdtempSync(join(tmpdir(), 'splunk-otel-preload-'));
    const pkg = join(cwd, 'node_modules', '@splunk', 'otel');
    mkdirSync(pkg, { recursive: true });
    const root = join(__dirname, '..');
    for (const file of ['package.json', 'instrument.js']) {
      copyFileSync(join(root, file), join(pkg, file));
    }
    symlinkSync(join(root, 'src'), join(pkg, 'lib'), 'junction');
    symlinkSync(
      join(root, 'node_modules', '@opentelemetry'),
      join(cwd, 'node_modules', '@opentelemetry'),
      'junction'
    );
  });
  after(() => rmSync(cwd, { force: true, recursive: true }));

  function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(
      process.execPath,
      [
        '--require',
        require.resolve('ts-node/register/transpile-only'),
        ...args,
      ],
      {
        cwd,
        env: {
          ...process.env,
          TS_NODE_PROJECT: require.resolve('../tsconfig.json'),
          OTEL_SERVICE_NAME: 'preload-test',
          OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED: 'false',
          OTEL_INSTRUMENTATION_DNS_ENABLED: 'true',
          OTEL_TRACES_EXPORTER: 'console',
          OTEL_LOGS_EXPORTER: 'console',
          SPLUNK_AUTOMATIC_LOG_COLLECTION: 'true',
          ...env,
        },
        encoding: 'utf8',
        timeout: 30_000,
      }
    );
    if (result.error) throw result.error;
    return result;
  }

  it('keeps tracing startup and the metric exporter implementation private', () => {
    for (const id of [
      '@splunk/otel/lib/tracing',
      '@splunk/otel/lib/metrics/ConsoleMetricExporter',
    ]) {
      assert.throws(() => require.resolve(id), {
        code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
      });
    }
  });

  it('starts CommonJS instrumentation with either spelling of the preload', () => {
    const result = run([
      '--eval',
      `
      require('@splunk/otel/instrument.js');
      require('@splunk/otel/instrument');
      require('@opentelemetry/api').trace.getTracer('test').startSpan('cjs-preload').end();
      require(${JSON.stringify(require.resolve('../src/start'))}).stop();
    `,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /name: 'cjs-preload'/);
  });

  it(
    'reports the ESM minimum before starting the SDK or the application',
    { skip: supportsEsm },
    () => {
      const result = run(
        [
          '--import',
          esmEntry,
          '--input-type=module',
          '--eval',
          'console.log("application started")',
        ],
        { OTEL_CONFIG_FILE: 'missing.yaml' }
      );
      assert.equal(result.status, 1, result.stderr);
      assert.match(
        result.stderr,
        /ESM auto-instrumentation requires Node\.js 22\.22\.3/
      );
      assert.ok(
        result.stderr.includes(`Running ${process.version}`),
        result.stderr
      );
      assert.doesNotMatch(result.stdout, /application started/);
    }
  );

  for (const [name, flag] of [
    ['instruments ESM named imports and mixed dependencies', undefined],
    [
      'loads native ESM when require(esm) is disabled',
      '--no-experimental-require-module',
    ],
    [
      'reuses an explicitly registered OTel loader',
      '--experimental-loader=@opentelemetry/instrumentation/hook.mjs',
    ],
  ] as const) {
    it(
      name,
      {
        skip:
          !supportsEsm ||
          (flag !== undefined &&
            !process.allowedNodeEnvironmentFlags.has(flag)),
      },
      () => {
        const result = run([
          ...(flag ? [flag] : []),
          '--import',
          esmEntry,
          require.resolve('./fixtures/esm-preload.mjs'),
        ]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          result.stdout.match(/name: 'dns\.lookup'/g)?.length,
          1,
          result.stdout
        );
        assert.match(result.stdout, /name: 'esm-parent'/);
        assert.match(result.stdout, /body: 'esm-log'/);
      }
    );
  }
});
