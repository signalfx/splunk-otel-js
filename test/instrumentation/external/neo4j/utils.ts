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
import { strict as assert } from 'assert';
import { QueryResult } from 'neo4j-driver';
import { ReadableSpan } from '@opentelemetry/sdk-trace';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';

export const normalizeResponse = (response: QueryResult) => {
  return JSON.stringify(
    response.records.map((r) => {
      const record = r.toObject();
      const normalized: Record<string, unknown> = {};

      for (const k in record) {
        const node = record[k];
        normalized[k] = {
          labels: node['labels'],
          properties: node['properties'],
        };
      }

      return normalized;
    })
  );
};

export const assertSpan = (span: ReadableSpan, completed = true) => {
  assert.strictEqual(span.kind, SpanKind.CLIENT);
  assert.strictEqual(span.status.code, SpanStatusCode.UNSET);
  assert.strictEqual(span.attributes['db.system.name'], 'neo4j');
  if (completed) assert.strictEqual(span.attributes['db.namespace'], 'neo4j');
  assert.strictEqual(span.attributes['server.address'], 'localhost');
  assert.strictEqual(span.attributes['server.port'], 11011);
  assert.strictEqual(span.attributes['network.transport'], 'tcp');
  for (const key of [
    'db.system',
    'db.name',
    'db.user',
    'db.operation',
    'db.statement',
    'net.peer.name',
    'net.peer.port',
    'net.transport',
  ])
    assert.ok(!(key in span.attributes), key);
};
