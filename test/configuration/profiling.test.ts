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
import { _setDefaultOptions } from '../../src/profiling';
import {
  resetConfiguration,
  setGlobalConfiguration,
} from '../../src/configuration';
import { parseOptionsAndConfigureInstrumentations } from '../../src/instrumentations';
import { strict as assert } from 'assert';
import { afterEach, describe, it } from 'node:test';
import { loadAndSetExampleConfig, parseConfigYaml } from './utils';

describe('profiling via config file', () => {
  afterEach(resetConfiguration);

  it('sets up profiling options', () => {
    loadAndSetExampleConfig();
    const { profilingOptions } = parseOptionsAndConfigureInstrumentations();

    assert.deepStrictEqual(
      profilingOptions.resource.attributes['string_key'],
      'test_value'
    );
    assert.deepStrictEqual(profilingOptions.serviceName, 'test_service');
    assert.deepStrictEqual(
      profilingOptions.endpoint,
      'http://collector:4318/v1/logs'
    );

    assert.deepStrictEqual(profilingOptions.memoryProfilingEnabled, true);
    assert.deepStrictEqual(profilingOptions.callstackInterval, 5);
  });

  it('resolves the collection duration from options, configuration, or the default', (t) => {
    const key = 'SPLUNK_CPU_PROFILER_COLLECTION_INTERVAL';
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });

    delete process.env[key];
    assert.equal(_setDefaultOptions().collectionDuration, 30_000);

    process.env[key] = '250';
    assert.equal(_setDefaultOptions().collectionDuration, 250);
    assert.equal(
      _setDefaultOptions({ collectionDuration: 125 }).collectionDuration,
      125
    );

    setGlobalConfiguration(
      parseConfigYaml(`
file_format: '1.0'
distribution:
  splunk:
    profiling:
      always_on:
        cpu_profiler:
          collection_interval: 500
`)
    );
    assert.equal(_setDefaultOptions().collectionDuration, 500);
    assert.equal(
      _setDefaultOptions({ collectionDuration: 125 }).collectionDuration,
      125
    );
    assert.equal(
      _setDefaultOptions({ collectionDuration: 600_001 }).collectionDuration,
      600_000
    );
  });
});
