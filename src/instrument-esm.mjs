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

import { createRequire, syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as workerThreads from 'node:worker_threads';
import { supportsSyncHooks } from 'import-in-the-middle/supports-sync-hooks.mjs';

if (!workerThreads.isInternalThread) await preload();

async function preload() {
  if (!supportsSyncHooks()) {
    throw new Error(
      `@splunk/otel ESM auto-instrumentation requires Node.js 22.22.3+ on 22.x, 24.11.1+ on 24.x, 25.1.0+ on 25.x, or 26+. Running ${process.version}.`
    );
  }
  const require = createRequire(import.meta.url);
  if (!require('./instrument').started) return;

  // Use the registry where OTel installed its instrumentation callbacks.
  const fromOTel = createRequire(
    require.resolve('@opentelemetry/instrumentation')
  );
  const { Hook } = fromOTel('import-in-the-middle');
  // An existing loader replays the static import of node:module above.
  let alreadyRegistered = false;
  new Hook(['module'], () => {
    alreadyRegistered = true;
  }).unhook();
  if (alreadyRegistered) return;

  const version = fromOTel('import-in-the-middle/package.json').version;
  const [major, minor] = version.split('.').map(Number);
  // OTel accepts 3.0.x, but shouldInclude was added in 3.2.0.
  if (major < 3 || (major === 3 && minor < 2)) {
    throw new Error(
      `@opentelemetry/instrumentation resolved import-in-the-middle ${version}. Update that dependency to ^3.7.1 to enable @splunk/otel ESM auto-instrumentation.`
    );
  }
  const loader = fromOTel.resolve('import-in-the-middle/register-hooks.mjs');
  const { register } = await import(pathToFileURL(loader).href);
  register({
    shouldInclude(url) {
      if (!url.startsWith('node:')) return true;
      // Trigger OTel's CommonJS hook once and share the patched methods with ESM.
      process.getBuiltinModule(url);
      syncBuiltinESMExports();
      return false;
    },
  });
}
