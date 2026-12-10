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
import type {
  AttributeNameValueConfigModel as AttributeNameValue,
  IncludeExcludeConfigModel as IncludeExclude,
} from '@opentelemetry/sdk-config';

export type SignalName = 'traces' | 'metrics' | 'logs';

export function configuredOtlpEndpoint(
  signal: SignalName,
  endpoint?: string | null
) {
  return endpoint ?? `http://localhost:4318/v1/${signal}`;
}

export function wildcardPattern(value: string) {
  const pattern = value
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${pattern}$`, 'su');
}

export function attributeFilter(filter: IncludeExclude) {
  const include = filter.included?.map(wildcardPattern);
  const exclude = filter.excluded?.map(wildcardPattern);
  return (key: string) =>
    (include === undefined || include.some((pattern) => pattern.test(key))) &&
    !exclude?.some((pattern) => pattern.test(key));
}

export function matchesAttributeType({ type, value }: AttributeNameValue) {
  if (value === null) return true;
  const [scalarType, array] = (type ?? 'string').split('_');
  if (Array.isArray(value) !== (array === 'array')) return false;
  const values = Array.isArray(value) ? value : [value];
  return values.every((item) => {
    switch (scalarType) {
      case 'int':
        return Number.isInteger(item);
      case 'double':
        return typeof item === 'number';
      case 'bool':
        return typeof item === 'boolean';
      default:
        return typeof item === 'string';
    }
  });
}
