/*
 * Copyright Splunk Inc., Aspecto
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
import type { Attributes } from '@opentelemetry/api';
import type { ResultSummary, Session } from 'neo4j-driver';
import {
  ATTR_DB_NAMESPACE,
  ATTR_DB_RESPONSE_STATUS_CODE,
  ATTR_ERROR_TYPE,
  ATTR_NETWORK_PEER_ADDRESS,
  ATTR_NETWORK_PEER_PORT,
  ATTR_NETWORK_TRANSPORT,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
} from '@opentelemetry/semantic-conventions';

interface DriverAddress {
  _host?: string;
  _port?: number | string;
}
interface ConnectionHolder {
  _database?: string;
  _connectionProvider?: {
    _address?: DriverAddress;
    _seedRouter?: DriverAddress;
  };
}
export interface RunTarget {
  _database?: string;
  _mode?: string;
  _readConnectionHolder?: ConnectionHolder;
  _writeConnectionHolder?: ConnectionHolder;
  _connectionHolder?: ConnectionHolder;
}

export function getSessionAttributes(session: RunTarget): Attributes {
  const holder =
    session._connectionHolder ??
    (session._mode === 'WRITE'
      ? session._writeConnectionHolder
      : session._readConnectionHolder);
  const provider = holder?._connectionProvider;
  const address = provider?._address ?? provider?._seedRouter;
  const database = session._database || holder?._database;
  const attributes: Attributes = { [ATTR_NETWORK_TRANSPORT]: 'tcp' };
  if (database) attributes[ATTR_DB_NAMESPACE] = database;
  if (address?._host) {
    attributes[ATTR_SERVER_ADDRESS] = address._host.replace(/^\[|\]$/g, '');
    const port = Number(address._port);
    if (Number.isInteger(port) && port > 0 && port !== 7687)
      attributes[ATTR_SERVER_PORT] = port;
  }
  return attributes;
}

export function getQueryText(
  query: Parameters<Session['run']>[0],
  parameters: unknown,
  capture?: boolean
): string | undefined {
  if (capture === false || query == null) return;
  let text: string;
  if (typeof query === 'string' || query instanceof String) {
    text = String(query);
  } else {
    text = query.text;
    parameters = query.parameters;
  }
  if (typeof text !== 'string') return;
  if (capture === true) return text.slice(0, 16384);
  // Only collect parameterized templates by default. Omit mixed literals,
  // quoted identifiers and comments when their contents cannot be classified safely.
  if (
    text.length <= 16384 &&
    parameters &&
    typeof parameters === 'object' &&
    Object.keys(parameters).length &&
    text.includes('$') &&
    !/['"`]|\/\/|\/\*|\b(?:\d|true\b|false\b|null\b)/i.test(text)
  )
    return text;
  return undefined;
}

export function getSummaryAttributes(summary: ResultSummary): Attributes {
  const attributes: Attributes = {};
  if (summary.database?.name)
    attributes[ATTR_DB_NAMESPACE] = summary.database.name;
  if (summary.server?.address) {
    const peer = URL.parse(`bolt://${summary.server.address}`);
    if (peer?.hostname)
      attributes[ATTR_NETWORK_PEER_ADDRESS] = peer.hostname.replace(
        /^\[|\]$/g,
        ''
      );
    if (peer?.port) attributes[ATTR_NETWORK_PEER_PORT] = Number(peer.port);
  }
  return attributes;
}

export function getErrorAttributes(error: unknown): Attributes {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !code || code === 'N/A') return {};
  return code.startsWith('Neo.')
    ? { [ATTR_DB_RESPONSE_STATUS_CODE]: code, [ATTR_ERROR_TYPE]: code }
    : { [ATTR_ERROR_TYPE]: code };
}
