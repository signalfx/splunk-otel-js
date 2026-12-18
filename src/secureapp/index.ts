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
import { logs } from '@opentelemetry/api';
import { getConfigBoolean, getConfigNumber } from '../configuration';
import { SecureAppInstrumentation } from './instrumentation';
import type { SecureAppInstrumentationConfig, SecureappOptions } from './types';

export { SecureAppInstrumentation } from './instrumentation';
export type { SecureAppInstrumentationConfig, SecureappOptions } from './types';

export type SecureappHandle = { stop: () => void };

export function startSecureapp(
  options: SecureappOptions
): SecureappHandle | undefined {
  const Instrumentation = options.instrumentation || SecureAppInstrumentation;
  if (!Instrumentation) {
    return undefined;
  }

  const config: SecureAppInstrumentationConfig = {
    dependencyScanInterval:
      options.dependencyScanInterval ??
      getConfigNumber('SPLUNK_SECUREAPP_DEPENDENCY_SCAN_INTERVAL', 86400000),
    initialDelaySeconds:
      options.initialDelaySeconds ??
      getConfigNumber('SPLUNK_SECUREAPP_DEPENDENCY_INITIAL_DELAY', 60),
    runtimePackagesOnly:
      options.runtimePackagesOnly ??
      getConfigBoolean('SPLUNK_SECUREAPP_RUNTIME_PACKAGES_ONLY', true),
    noSelfReport:
      options.noSelfReport ??
      getConfigBoolean('SPLUNK_SECUREAPP_NO_SELF_REPORT', false),
  };

  const instrumentation = new Instrumentation(config);
  instrumentation.setLoggerProvider?.(logs.getLoggerProvider());
  return { stop: () => instrumentation.disable() };
}
