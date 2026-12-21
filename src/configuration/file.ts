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

import { readFileSync, statSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { getStringFromEnv } from '@opentelemetry/core';
import {
  parseConfigFile,
  type ConfigurationModel,
} from '@opentelemetry/sdk-config';
import type { LogLevel } from '../types';
import { matchesAttributeType } from './convert';
import { validateSplunkConfig, type SplunkConfiguration } from './splunk';

export type DistroConfiguration = ConfigurationModel & {
  distribution?: { splunk?: SplunkConfiguration };
};

// These two headers are needed before parseConfigFile: the SDK consumes
// file_format and emits version diagnostics through the current OTel logger.
function headerString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value
    .split('$$')
    .map((chunk) =>
      chunk.replace(/\$\{([^}]+)\}/g, (reference, expression: string) => {
        const match =
          /^(?:env:)?([a-zA-Z_][a-zA-Z0-9_]*)(?::-([^\n\r]*))?$/.exec(
            expression
          );
        if (!match)
          throw new Error(`Invalid environment substitution: ${reference}`);
        return getStringFromEnv(match[1]) || (match[2] ?? '');
      })
    )
    .join('$');
}

export function fileLogLevel(severity?: string | null): LogLevel {
  switch (severity?.replace(/[2-4]$/, '')) {
    case 'trace':
      return 'verbose';
    case 'debug':
      return 'debug';
    case 'warn':
      return 'warn';
    case 'error':
    case 'fatal':
      return 'error';
    default:
      return 'info';
  }
}

export function loadConfigurationFile(
  path: string,
  beforeVersionWarning?: (level: string) => void
): DistroConfiguration {
  if (!statSync(path).isFile())
    throw new Error(`Expected a regular YAML file: ${path}`);
  // sdk-config 0.302 does not surface YAML parser errors, including duplicate keys.
  const headers = parseYaml(readFileSync(path, 'utf8'), { version: '1.2' });
  const version = headerString(headers?.file_format);
  const parts =
    version && /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  if (!parts)
    throw new Error(
      'Expected file_format to be a quoted "MAJOR.MINOR" version string.'
    );
  // The SDK emits this warning synchronously, before returning the resolved
  // log_level. Set up diagnostics early only for versions that need it.
  if (Number(parts[1]) === 1 && Number(parts[2]) > 2)
    beforeVersionWarning?.(fileLogLevel(headerString(headers?.log_level)));

  const config = parseConfigFile(path);
  if (config.distribution?.splunk !== undefined)
    validateSplunkConfig(config.distribution.splunk);
  for (const [index, attr] of (config.resource?.attributes ?? []).entries()) {
    if (!matchesAttributeType(attr)) {
      throw new Error(
        `Invalid OpenTelemetry configuration at /resource/attributes/${index}/value: expected ${attr.type ?? 'string'}`
      );
    }
  }
  return config;
}
