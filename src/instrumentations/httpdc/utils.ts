/*
 * Copyright Splunk Inc., The OpenTelemetry Authors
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
import {
  context,
  Attributes,
  DiagLogger,
  Span,
  SpanKind,
  SpanStatusCode,
} from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';
import {
  ATTR_CLIENT_ADDRESS,
  ATTR_ERROR_TYPE,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_REQUEST_METHOD_ORIGINAL,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_HTTP_ROUTE,
  ATTR_NETWORK_PEER_ADDRESS,
  ATTR_NETWORK_PEER_PORT,
  ATTR_NETWORK_PROTOCOL_VERSION,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ATTR_URL_FULL,
  ATTR_URL_PATH,
  ATTR_URL_QUERY,
  ATTR_URL_SCHEME,
  ATTR_USER_AGENT_ORIGINAL,
} from '@opentelemetry/semantic-conventions';
import type {
  ClientRequest,
  IncomingMessage,
  OutgoingHttpHeader,
  RequestOptions,
  ServerResponse,
} from 'node:http';
import type { TLSSocket } from 'node:tls';
import { redactQuery, STR_REDACTED } from '../http-url';
import forwardedParse = require('forwarded-parse');
import { SYNTHETIC_BOT_NAMES, SYNTHETIC_TEST_NAMES } from './internal-types';
import {
  ATTR_USER_AGENT_SYNTHETIC_TYPE,
  USER_AGENT_SYNTHETIC_TYPE_VALUE_TEST,
  USER_AGENT_SYNTHETIC_TYPE_VALUE_BOT,
} from './semconv';

// ClientRequest exposes the normalized host and method, but not the destination
// port or whether credentials came from the URL or an Authorization header.
export function getClientRequestOptions(args: unknown[]): RequestOptions {
  const [input, overrides] = args;
  const isUrl = typeof input === 'string' || input instanceof URL;
  const url =
    typeof input === 'string'
      ? URL.parse(input)
      : input instanceof URL
        ? input
        : undefined;
  const raw = isUrl ? overrides : input;
  const options = raw && typeof raw === 'object' ? (raw as RequestOptions) : {};
  const {
    host,
    hostname = url?.hostname,
    port = url?.port,
    protocol = url?.protocol,
    method,
    auth = url?.username || url?.password,
    defaultPort,
    agent,
  } = options;
  return { host, hostname, port, protocol, method, auth, defaultPort, agent };
}

function parsePort(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value))
    return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535
    ? port
    : undefined;
}

function getClientPort(
  options: RequestOptions,
  protocol: string
): number | undefined {
  const agent = options.agent;
  const agentPort =
    agent && typeof agent === 'object' && 'defaultPort' in agent
      ? agent.defaultPort
      : undefined;
  return parsePort(
    options.port ||
      options.defaultPort ||
      agentPort ||
      (protocol === 'https:' ? 443 : 80)
  );
}

export function getClientErrorMetricAttributes(
  args: unknown[],
  protocol: string,
  error: Error
): Attributes {
  const options = getClientRequestOptions(args);
  const port = getClientPort(options, options.protocol || protocol);
  const attributes: Attributes = {
    [ATTR_HTTP_REQUEST_METHOD]: normalizeMethod(
      typeof options.method === 'string' ? options.method : undefined
    ),
    [ATTR_SERVER_ADDRESS]:
      typeof options.hostname === 'string'
        ? options.hostname
        : typeof options.host === 'string'
          ? options.host
          : 'localhost',
    [ATTR_ERROR_TYPE]: error.name,
  };
  if (port !== undefined) attributes[ATTR_SERVER_PORT] = port;
  return attributes;
}

function getClientUrl(
  request: ClientRequest,
  host: string,
  port: number | undefined,
  hasAuth: boolean,
  redactedQueryParams?: string[]
): string | undefined {
  const protocol = request.protocol || 'http:';
  const urlHost =
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const defaultPort = protocol === 'https:' ? 443 : 80;
  const authority =
    port === undefined || port === defaultPort ? urlHost : `${urlHost}:${port}`;
  let origin = `${protocol}//${authority}`;
  let path = request.path || '/';
  // A forward proxy can rewrite the request-target into absolute form.
  if (/^https?:\/\//i.test(path)) {
    const target = URL.parse(path);
    if (!target) return undefined;
    hasAuth ||= Boolean(target.username || target.password);
    origin = target.origin;
    path = target.pathname + target.search;
  } else {
    const fragment = path.indexOf('#');
    if (fragment !== -1) path = path.slice(0, fragment);
    if (!path.startsWith('/')) path = '/' + path;
  }
  if (hasAuth)
    origin = origin.replace('//', `//${STR_REDACTED}:${STR_REDACTED}@`);
  const query = path.indexOf('?');
  if (query !== -1)
    path = `${path.slice(0, query)}?${redactQuery(path.slice(query + 1), redactedQueryParams)}`;
  return origin + path;
}

export function getOutgoingRequestAttributes(
  request: ClientRequest,
  options: RequestOptions | undefined,
  redactedQueryParams?: string[],
  enableSyntheticSourceDetection = false
): Attributes {
  const protocol = request.protocol || 'http:';
  const host = request.host || 'localhost';
  // Requests constructed directly can reach the channel without going through http.request/get.
  const hostHeader = request.getHeader('host');
  const port = options
    ? getClientPort(options, protocol)
    : (parsePort(
        typeof hostHeader === 'string'
          ? parseHostHeader(hostHeader, protocol.slice(0, -1)).port
          : undefined
      ) ?? getClientPort({}, protocol));
  const method =
    typeof options?.method === 'string' ? options.method : request.method;
  const normalizedMethod = normalizeMethod(method);
  const userAgent = request.getHeader('user-agent');
  const attributes: Attributes = {
    [ATTR_HTTP_REQUEST_METHOD]: normalizedMethod,
    [ATTR_SERVER_ADDRESS]: host,
    [ATTR_SERVER_PORT]: port,
    [ATTR_URL_FULL]: getClientUrl(
      request,
      host,
      port,
      Boolean(options?.auth),
      redactedQueryParams
    ),
    [ATTR_USER_AGENT_ORIGINAL]: userAgent,
  };
  if (method !== normalizedMethod)
    attributes[ATTR_HTTP_REQUEST_METHOD_ORIGINAL] = method;
  if (enableSyntheticSourceDetection && userAgent)
    attributes[ATTR_USER_AGENT_SYNTHETIC_TYPE] = getSyntheticType(userAgent);
  return attributes;
}

export function parseResponseStatus(
  kind: SpanKind,
  statusCode?: number
): SpanStatusCode {
  const upperBound = kind === SpanKind.CLIENT ? 400 : 500;
  return statusCode != null && statusCode >= 100 && statusCode < upperBound
    ? SpanStatusCode.UNSET
    : SpanStatusCode.ERROR;
}

function getResponseAttributes(
  kind: SpanKind,
  statusCode?: number
): Attributes {
  const attributes: Attributes = {};
  if (statusCode !== undefined) {
    attributes[ATTR_HTTP_RESPONSE_STATUS_CODE] = statusCode;
    if (
      statusCode >= (kind === SpanKind.CLIENT ? 400 : 500) &&
      statusCode < 600
    ) {
      attributes[ATTR_ERROR_TYPE] = String(statusCode);
    }
  }
  return attributes;
}

export function setSpanWithError(span: Span, error: Error): void {
  span.setAttribute(ATTR_ERROR_TYPE, error.name);
  span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
  span.recordException(error);
}

export function getOutgoingResponseMetricAttributes(
  response: IncomingMessage
): Attributes {
  const attributes = getResponseAttributes(
    SpanKind.CLIENT,
    response.statusCode
  );
  if (response.socket)
    attributes[ATTR_NETWORK_PROTOCOL_VERSION] = response.httpVersion;
  return attributes;
}

function parseHostHeader(
  hostHeader: string,
  proto?: string
): { host: string; port?: string } {
  const notIPv6 = !hostHeader.startsWith('[');

  if (notIPv6) {
    const firstColonIndex = hostHeader.indexOf(':');
    // no semicolon implies ipv4 dotted syntax or host name without port
    // x.x.x.x
    // example.com
    if (firstColonIndex === -1) {
      if (proto === 'http') {
        return { host: hostHeader, port: '80' };
      }

      if (proto === 'https') {
        return { host: hostHeader, port: '443' };
      }

      return { host: hostHeader };
    }

    const secondColonIndex = hostHeader.indexOf(':', firstColonIndex + 1);
    // single semicolon implies ipv4 dotted syntax or host name with port
    // x.x.x.x:yyyy
    // example.com:yyyy
    if (secondColonIndex === -1) {
      return {
        host: hostHeader.substring(0, firstColonIndex),
        port: hostHeader.substring(firstColonIndex + 1),
      };
    }

    // if nothing above matches just return the host header
    return { host: hostHeader };
  }

  // more than 2 parts implies ipv6 syntax with multiple colons
  // [x:x:x:x:x:x:x:x]
  // [x:x:x:x:x:x:x:x]:yyyy
  const parts = hostHeader.split(':');
  if (parts[parts.length - 1].endsWith(']')) {
    if (proto === 'http') {
      return { host: hostHeader, port: '80' };
    }

    if (proto === 'https') {
      return { host: hostHeader, port: '443' };
    }
  } else if (parts[parts.length - 2].endsWith(']')) {
    return {
      host: parts.slice(0, -1).join(':'),
      port: parts[parts.length - 1],
    };
  }

  return { host: hostHeader };
}

/**
 * Get server.address and port according to http semconv 1.27
 * https://github.com/open-telemetry/semantic-conventions/blob/bf0a2c1134f206f034408b201dbec37960ed60ec/docs/http/http-spans.md#setting-serveraddress-and-serverport-attributes
 */
function getServerAddress(
  request: IncomingMessage,
  component: 'http' | 'https'
): { host: string; port?: string } | null {
  const forwardedHeader = request.headers['forwarded'];
  if (forwardedHeader) {
    for (const entry of parseForwardedHeader(forwardedHeader)) {
      if (entry.host) {
        return parseHostHeader(entry.host, entry.proto);
      }
    }
  }

  const xForwardedHost = request.headers['x-forwarded-host'];
  if (typeof xForwardedHost === 'string') {
    if (typeof request.headers['x-forwarded-proto'] === 'string') {
      return parseHostHeader(
        xForwardedHost,
        request.headers['x-forwarded-proto']
      );
    }

    if (Array.isArray(request.headers['x-forwarded-proto'])) {
      return parseHostHeader(
        xForwardedHost,
        request.headers['x-forwarded-proto'][0]
      );
    }

    return parseHostHeader(xForwardedHost);
  } else if (
    Array.isArray(xForwardedHost) &&
    typeof xForwardedHost[0] === 'string' &&
    xForwardedHost[0].length > 0
  ) {
    if (typeof request.headers['x-forwarded-proto'] === 'string') {
      return parseHostHeader(
        xForwardedHost[0],
        request.headers['x-forwarded-proto']
      );
    }

    if (Array.isArray(request.headers['x-forwarded-proto'])) {
      return parseHostHeader(
        xForwardedHost[0],
        request.headers['x-forwarded-proto'][0]
      );
    }

    return parseHostHeader(xForwardedHost[0]);
  }

  const host = request.headers['host'];
  if (typeof host === 'string' && host.length > 0) {
    return parseHostHeader(host, component);
  }

  return null;
}

export function getRemoteClientAddress(
  request: IncomingMessage
): string | null {
  const forwardedHeader = request.headers['forwarded'];
  if (forwardedHeader) {
    for (const entry of parseForwardedHeader(forwardedHeader)) {
      if (entry.for) {
        return removePortFromAddress(entry.for);
      }
    }
  }

  const xForwardedFor = request.headers['x-forwarded-for'];
  if (xForwardedFor) {
    let xForwardedForVal;
    if (typeof xForwardedFor === 'string') {
      xForwardedForVal = xForwardedFor;
    } else if (Array.isArray(xForwardedFor)) {
      xForwardedForVal = xForwardedFor[0];
    }

    if (typeof xForwardedForVal === 'string') {
      xForwardedForVal = xForwardedForVal.split(',')[0].trim();
      return removePortFromAddress(xForwardedForVal);
    }
  }

  const remote = request.socket.remoteAddress;
  if (remote) {
    return remote;
  }

  return null;
}

function removePortFromAddress(input: string): string {
  // This function can be replaced with SocketAddress.parse() once the minimum
  // supported Node.js version allows it.
  try {
    const { hostname: address } = new URL(`http://${input}`);

    if (address.startsWith('[') && address.endsWith(']')) {
      return address.slice(1, -1);
    }

    return address;
  } catch {
    return input;
  }
}

export function getIncomingRequestAttributes(
  request: IncomingMessage,
  options: {
    hookAttributes?: Attributes;
    enableSyntheticSourceDetection?: boolean;
    redactedQueryParamsServer?: string[];
  },
  logger: DiagLogger
): Attributes {
  const scheme = (request.socket as TLSSocket).encrypted ? 'https' : 'http';
  const serverAddress = getServerAddress(request, scheme);
  const normalizedMethod = normalizeMethod(request.method);
  const userAgent = request.headers['user-agent'];
  const attributes: Attributes = {
    [ATTR_HTTP_REQUEST_METHOD]: normalizedMethod,
    [ATTR_URL_SCHEME]: scheme,
    [ATTR_SERVER_ADDRESS]: serverAddress?.host,
    [ATTR_NETWORK_PEER_ADDRESS]: request.socket.remoteAddress,
    [ATTR_NETWORK_PEER_PORT]: request.socket.remotePort,
    [ATTR_NETWORK_PROTOCOL_VERSION]: request.httpVersion,
    [ATTR_USER_AGENT_ORIGINAL]: userAgent,
  };
  const url = URL.parse(
    request.url ?? '/',
    `${scheme}://${request.headers.host || 'localhost'}`
  );
  if (url) {
    attributes[ATTR_URL_PATH] = url.pathname;
    if (url.search)
      attributes[ATTR_URL_QUERY] = redactQuery(
        url.search,
        options.redactedQueryParamsServer
      );
  } else {
    logger.verbose('Unable to get URL from request');
  }
  const clientAddress = getRemoteClientAddress(request);
  if (clientAddress !== null) attributes[ATTR_CLIENT_ADDRESS] = clientAddress;
  const port = parsePort(serverAddress?.port);
  if (port !== undefined) attributes[ATTR_SERVER_PORT] = port;
  if (request.method !== normalizedMethod)
    attributes[ATTR_HTTP_REQUEST_METHOD_ORIGINAL] = request.method;
  if (options.enableSyntheticSourceDetection && userAgent)
    attributes[ATTR_USER_AGENT_SYNTHETIC_TYPE] = getSyntheticType(userAgent);
  return Object.assign(attributes, options.hookAttributes);
}

export function getIncomingRequestAttributesOnResponse(
  response: ServerResponse,
  requestContext = context.active()
): Attributes {
  const attributes = getResponseAttributes(
    SpanKind.SERVER,
    response.headersSent ? response.statusCode : undefined
  );
  const rpcMetadata = getRPCMetadata(requestContext);
  if (rpcMetadata?.type === RPCType.HTTP && rpcMetadata.route !== undefined) {
    attributes[ATTR_HTTP_ROUTE] = rpcMetadata.route;
  }
  return attributes;
}

export function headerCapture(type: 'request' | 'response', headers: string[]) {
  const names = new Set(headers.map((header) => header.toLowerCase()));
  return (
    getHeader: (name: string) => OutgoingHttpHeader | undefined
  ): Attributes => {
    const attributes: Attributes = {};
    for (const name of names) {
      const value = getHeader(name);
      if (value !== undefined) {
        attributes[`http.${type}.header.${name}`] = Array.isArray(value)
          ? value
          : [String(value)];
      }
    }
    return attributes;
  };
}

const KNOWN_METHODS = new Set([
  // methods from https://www.rfc-editor.org/rfc/rfc9110.html#name-methods
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',

  // PATCH from https://www.rfc-editor.org/rfc/rfc5789.html
  'PATCH',

  // QUERY from https://datatracker.ietf.org/doc/draft-ietf-httpbis-safe-method-w-body/
  'QUERY',
]);

function normalizeMethod(method?: string | null) {
  if (method == null) {
    return 'GET';
  }

  const upper = method.toUpperCase();
  if (KNOWN_METHODS.has(upper)) {
    return upper;
  }

  return '_OTHER';
}

function parseForwardedHeader(header: string): Record<string, string>[] {
  try {
    return forwardedParse(header);
  } catch {
    return [];
  }
}

const getSyntheticType = (
  userAgent: OutgoingHttpHeader
): string | undefined => {
  const userAgentString: string = String(userAgent).toLowerCase();
  for (const name of SYNTHETIC_TEST_NAMES) {
    if (userAgentString.includes(name)) {
      return USER_AGENT_SYNTHETIC_TYPE_VALUE_TEST;
    }
  }
  for (const name of SYNTHETIC_BOT_NAMES) {
    if (userAgentString.includes(name)) {
      return USER_AGENT_SYNTHETIC_TYPE_VALUE_BOT;
    }
  }
  return;
};
