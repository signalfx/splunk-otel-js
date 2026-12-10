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
import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import {
  configuredServers,
  endpointName,
  getOperationAttributes,
  getResponseAttributes,
  normalizeArguments,
} from '../../../../src/instrumentations/external/elasticsearch/utils';
import type { ApiResponse } from '@elastic/elasticsearch/lib/Transport';

it('uses REST endpoint identifiers and comma-separated index names', () => {
  assert.equal(endpointName('client', 'searchTemplate'), 'search_template');
  assert.equal(
    endpointName('asyncSearch', 'getStatus'),
    'async_search.get_status'
  );
  assert.deepEqual(getOperationAttributes('search', { index: ['a', 'b'] }), {
    'db.operation.name': 'search',
    'db.collection.name': 'a,b',
  });
  for (const index of [undefined, [], {}, () => {}])
    assert.deepEqual(getOperationAttributes('search', { index }), {
      'db.operation.name': 'search',
    });
});

it('counts bulk actions, without counting document lines as operations', () => {
  const bulk = (body: unknown[]) => getOperationAttributes('bulk', { body });
  assert.deepEqual(
    bulk([{ delete: { _index: 'a' } }, { delete: { _index: 'a' } }]),
    {
      'db.operation.name': 'bulk delete',
      'db.collection.name': 'a',
      'db.operation.batch.size': 2,
    }
  );
  assert.deepEqual(
    bulk([
      { index: { _index: 'a' } },
      { delete: 'document field' },
      { delete: { _index: 'b' } },
    ]),
    {
      'db.operation.name': 'bulk',
      'db.operation.batch.size': 2,
    }
  );
  assert.deepEqual(bulk([{ delete: { _index: 'a' } }]), {
    'db.operation.name': 'delete',
    'db.collection.name': 'a',
  });
  assert.deepEqual(bulk([]), {
    'db.operation.name': 'bulk',
    'db.operation.batch.size': 0,
  });
});

it('recognizes pre-serialized bulk and multi-search requests', () => {
  const ndjson =
    '{"delete":{"_index":"a"}}\n{"index":{"_index":"a"}}\n{"field":"document"}\n';
  for (const body of [ndjson, Buffer.from(ndjson)]) {
    assert.deepEqual(getOperationAttributes('bulk', { body }), {
      'db.operation.name': 'bulk',
      'db.operation.batch.size': 2,
      'db.collection.name': 'a',
    });
  }
  assert.deepEqual(
    getOperationAttributes('msearch', {
      body: [{ index: 'a' }, {}, { index: 'b' }, {}],
    }),
    {
      'db.operation.name': 'bulk search',
      'db.operation.batch.size': 2,
    }
  );
  assert.deepEqual(getOperationAttributes('bulk', { body: 'invalid' }), {
    'db.operation.name': 'bulk',
  });
});

it('uses configured addresses independently of the selected connection', () => {
  const servers = (...urls: string[]) =>
    configuredServers(urls.map((url) => new URL(url)));
  assert.deepEqual(servers('https://localhost'), {
    'server.address': 'localhost',
  });
  assert.deepEqual(servers('http://[::1]:9200'), {
    'server.address': '::1',
    'server.port': 9200,
  });
  assert.deepEqual(servers('https://b', 'https://a:9201'), {
    'server.address': 'a:9201,b:443',
  });
  assert.deepEqual(servers(), {});
});

it('reconstructs the request URL and scrubs credentials, signatures and query text', () => {
  const response = {
    statusCode: 404,
    headers: {},
    meta: {
      connection: { url: new URL('https://user:pass@localhost/prefix/') },
      request: {
        params: {
          method: 'GET',
          path: '/idx/_doc/123',
          querystring: 'pretty=true&sig=secret&q=sensitive',
        },
      },
    },
  } as ApiResponse;
  assert.deepEqual(
    getResponseAttributes(response, { index: 'idx', id: '123', pretty: true }),
    {
      'db.response.status_code': '404',
      'error.type': '404',
      'http.request.method': 'GET',
      'url.full':
        'https://REDACTED:REDACTED@localhost/prefix/idx/_doc/123?pretty=true&sig=REDACTED&q=REDACTED',
      'db.operation.parameter.index': 'idx',
      'db.operation.parameter.id': '123',
      'network.peer.address': 'localhost',
      'network.peer.port': 443,
    }
  );
  assert.deepEqual(getResponseAttributes(undefined, {}), {});
});

it('preserves callback and promise argument overloads', () => {
  const cb = () => {};
  assert.deepEqual(normalizeArguments(cb, undefined, undefined), [{}, {}, cb]);
  assert.deepEqual(normalizeArguments({ index: 'a' }, cb, undefined), [
    { index: 'a' },
    {},
    cb,
  ]);
  assert.deepEqual(normalizeArguments({ index: 'a' }, undefined, undefined), [
    { index: 'a' },
    undefined,
    undefined,
  ]);
});
