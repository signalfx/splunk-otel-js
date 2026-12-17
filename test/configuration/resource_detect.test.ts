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
import { test } from 'node:test';
import { detectResource } from '../utils';
import { loadAndSetExampleConfig } from './utils';
import {
  resetConfiguration,
  setGlobalConfiguration,
} from '../../src/configuration';
import { strict as assert } from 'assert';
import {
  ATTR_HOST_NAME,
  ATTR_PROCESS_RUNTIME_NAME,
  ATTR_SERVICE_INSTANCE_ID,
} from '@opentelemetry/semantic-conventions/incubating';

test('resource detection from file configuration', async () => {
  loadAndSetExampleConfig();
  const resource = detectResource();
  await resource.waitForAsyncAttributes?.();

  // The example includes process.* and excludes process.command_args.
  assert.equal(resource.attributes[ATTR_SERVICE_INSTANCE_ID], undefined);
  assert.equal(resource.attributes['process.command_args'], undefined);

  // process detector
  assert.deepStrictEqual(
    resource.attributes[ATTR_PROCESS_RUNTIME_NAME],
    'nodejs'
  );

  // host detector
  assert.equal(resource.attributes[ATTR_HOST_NAME], undefined);
  assert.equal(resource.attributes['os.type'], undefined);
});

test('a configuration file selects which environment attributes are detected', (t) => {
  t.after(resetConfiguration);
  const originalEnv = process.env;
  process.env = {
    ...originalEnv,
    OTEL_RESOURCE_ATTRIBUTES: 'from.env=yes,service.name=from-attributes',
    OTEL_SERVICE_NAME: 'from-service-name',
  };
  t.after(() => {
    process.env = originalEnv;
  });

  setGlobalConfiguration({ file_format: '1.2' });
  let resource = detectResource();
  assert.equal(resource.attributes['from.env'], undefined);
  assert.equal(resource.attributes['service.name'], undefined);
  assert.equal(resource.attributes[ATTR_SERVICE_INSTANCE_ID], undefined);

  setGlobalConfiguration({
    file_format: '1.2',
    resource: { 'detection/development': { detectors: [{ service: {} }] } },
  });
  resource = detectResource();
  assert.equal(resource.attributes['from.env'], undefined);
  assert.equal(resource.attributes['service.name'], 'from-service-name');
  assert.equal(typeof resource.attributes[ATTR_SERVICE_INSTANCE_ID], 'string');
});
