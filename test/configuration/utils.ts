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
import { loadConfigurationFile } from '../../src/configuration/file';
import { setGlobalConfiguration } from '../../src/configuration';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

export function withConfigFile<T>(source: string, run: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'splunk-config-'));
  try {
    const path = join(dir, 'config.yaml');
    writeFileSync(path, source);
    return run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function parseConfigYaml(source: string) {
  return withConfigFile(source, loadConfigurationFile);
}

export function exampleConfigPath(): string {
  return join(__dirname, 'example-config.yaml');
}

export function loadAndSetConfig(path: string) {
  setGlobalConfiguration(loadConfigurationFile(path));
}

export function loadAndSetExampleConfig() {
  loadAndSetConfig(exampleConfigPath());
}
