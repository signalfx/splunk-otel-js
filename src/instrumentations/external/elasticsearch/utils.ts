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
import { Attributes } from '@opentelemetry/api';
import type { ApiResponse } from '@elastic/elasticsearch/lib/Transport';
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_BATCH_SIZE,
  ATTR_DB_OPERATION_NAME,
  ATTR_DB_RESPONSE_STATUS_CODE,
  ATTR_ERROR_TYPE,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_NETWORK_PEER_ADDRESS,
  ATTR_NETWORK_PEER_PORT,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ATTR_URL_FULL,
} from '@opentelemetry/semantic-conventions';
import {
  ATTR_DB_OPERATION_PARAMETER,
  ATTR_ELASTICSEARCH_NODE_NAME,
} from '@opentelemetry/semantic-conventions/incubating';
import {
  DEFAULT_QUERY_STRINGS_TO_REDACT,
  redactQuery,
  STR_REDACTED,
} from '../../http-url';

export type RequestParams = Record<string, unknown>;

// The v7 client keeps application queries in these URL parameters on some endpoints.
const sensitiveQueryParams = [
  ...DEFAULT_QUERY_STRINGS_TO_REDACT,
  'q',
  'source',
  'scroll_id',
  'api_key',
  'access_token',
  'password',
];

function pathValue(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number')
    return String(value);
  if (
    Array.isArray(value) &&
    value.length &&
    value.every((v) => typeof v === 'string' || typeof v === 'number')
  )
    return value.join(',');
  return undefined;
}

export function endpointName(namespace: string, method: string) {
  const name = namespace === 'client' ? method : `${namespace}.${method}`;
  return name.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
}

export function getOperationAttributes(
  endpoint: string,
  params: RequestParams
): Attributes {
  const attrs: Attributes = { [ATTR_DB_OPERATION_NAME]: endpoint };
  const index = pathValue(params.index);
  if (index) attrs[ATTR_DB_COLLECTION_NAME] = index;
  const multiSearch = endpoint === 'msearch' || endpoint === 'msearch_template';
  if (endpoint !== 'bulk' && !multiSearch) return attrs;

  let lines: unknown[];
  const body = params.body;
  if (Array.isArray(body)) {
    lines = body;
  } else if (
    (typeof body === 'string' || Buffer.isBuffer(body)) &&
    body.length <= 1_048_576
  ) {
    // Limit auxiliary allocations for already-serialized data. Never consume a stream.
    lines = String(body).trimEnd().split('\n');
    if (lines.length === 1 && lines[0] === '') lines = [];
  } else {
    return attrs;
  }
  let count = 0;
  let commonAction: string | undefined;
  let commonIndex: string | undefined;
  for (let i = 0; i < lines.length;) {
    let line = lines[i];
    if (typeof line === 'string') {
      try {
        line = JSON.parse(line);
      } catch {
        return attrs;
      }
    }
    if (!line || typeof line !== 'object') return attrs;
    const metadata = line as Record<string, unknown>;
    const action = multiSearch ? endpoint.slice(1) : Object.keys(metadata)[0];
    if (
      !multiSearch &&
      !['create', 'delete', 'index', 'update'].includes(action)
    )
      return attrs;
    const fields = multiSearch
      ? metadata
      : (metadata[action] as Record<string, unknown> | undefined);
    const target =
      pathValue(multiSearch ? fields?.index : fields?._index) || index;
    if (count === 0) {
      commonAction = action;
      commonIndex = target;
    } else {
      if (commonAction !== action) commonAction = undefined;
      if (commonIndex !== target) commonIndex = undefined;
    }
    i += action === 'delete' ? 1 : 2;
    if (i > lines.length) return attrs;
    count++;
  }
  if (count > 0) {
    if (commonIndex) attrs[ATTR_DB_COLLECTION_NAME] = commonIndex;
    else delete attrs[ATTR_DB_COLLECTION_NAME];
  }
  if (count !== 1) attrs[ATTR_DB_OPERATION_BATCH_SIZE] = count;
  attrs[ATTR_DB_OPERATION_NAME] = commonAction
    ? count === 1
      ? commonAction
      : `bulk ${commonAction}`
    : 'bulk';
  return attrs;
}

export function normalizeArguments(
  params: unknown,
  options: unknown,
  callback: unknown
): [RequestParams, object | undefined, Function | undefined] {
  if (typeof params === 'function') return [{}, {}, params];
  if (typeof options === 'function')
    return [(params ?? {}) as RequestParams, {}, options];
  return [
    (params ?? {}) as RequestParams,
    options as object | undefined,
    typeof callback === 'function' ? callback : undefined,
  ];
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

export function configuredServers(urls: URL[]): Attributes {
  if (!urls.length) return {};
  if (urls.length === 1) {
    const [url] = urls;
    const attrs: Attributes = { [ATTR_SERVER_ADDRESS]: hostname(url) };
    if (url.port) attrs[ATTR_SERVER_PORT] = Number(url.port);
    return attrs;
  }
  const includePorts = urls.some((url) => url.port);
  const endpoints = urls.map((url) =>
    includePorts
      ? `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`
      : hostname(url)
  );
  return { [ATTR_SERVER_ADDRESS]: endpoints.sort().slice(0, 5).join(',') };
}

export function getResponseAttributes(
  response: ApiResponse | undefined,
  params: RequestParams,
  endpoint?: string
): Attributes {
  const attrs: Attributes = {};
  if (!response) return attrs;
  const { statusCode, headers, meta } = response;
  if (typeof statusCode === 'number' && statusCode > 0) {
    attrs[ATTR_DB_RESPONSE_STATUS_CODE] = String(statusCode);
    if (statusCode >= 400 && statusCode < 600)
      attrs[ATTR_ERROR_TYPE] = String(statusCode);
  }
  const cluster =
    headers?.['x-found-handling-cluster'] ??
    (endpoint === 'info' ||
    endpoint?.startsWith('cluster.') ||
    endpoint?.startsWith('nodes.')
      ? response.body?.cluster_name
      : undefined);
  if (typeof cluster === 'string' && cluster)
    attrs[ATTR_DB_NAMESPACE] = cluster;
  const node =
    headers?.['x-found-handling-instance'] ??
    (endpoint === 'info' ? response.body?.name : undefined);
  if (typeof node === 'string' && node)
    attrs[ATTR_ELASTICSEARCH_NODE_NAME] = node;
  const request = meta?.request?.params;
  if (request?.method)
    attrs[ATTR_HTTP_REQUEST_METHOD] = request.method.toUpperCase();
  const address = meta?.connection?.url;
  const url = address && URL.parse(String(address));
  if (!url) return attrs;
  attrs[ATTR_NETWORK_PEER_ADDRESS] = hostname(url);
  attrs[ATTR_NETWORK_PEER_PORT] = Number(
    url.port || (url.protocol === 'https:' ? 443 : 80)
  );
  if (!request?.path) return attrs;
  // The driver appends the endpoint to the connection's path prefix.
  url.pathname =
    url.pathname.replace(/\/$/, '') + '/' + request.path.replace(/^\//, '');
  if (url.username || url.password) url.username = url.password = STR_REDACTED;
  const query = new URLSearchParams(request.querystring);
  for (const [key, value] of query) url.searchParams.append(key, value);
  if (url.search) url.search = redactQuery(url.search, sensitiveQueryParams);
  attrs[ATTR_URL_FULL] = url.href;

  // The generated client separates schema path arguments from query parameters.
  const pathSegments = new Set(
    request.path.split('/').map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
  );
  for (const name of Object.keys(params)) {
    if (name === 'body' || name === 'method') continue;
    const key = name.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
    if (query.has(key) || query.has(name)) continue;
    const value = pathValue(params[name]);
    if (value && pathSegments.has(value))
      attrs[ATTR_DB_OPERATION_PARAMETER(key)] = value;
  }
  return attrs;
}
