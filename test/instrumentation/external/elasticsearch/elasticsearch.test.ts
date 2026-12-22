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
import { strict as assert } from 'assert';
import nock = require('nock');
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import {
  AggregationTemporality,
  DataPointType,
  MeterProvider,
} from '@opentelemetry/sdk-metrics';
import { TestMetricReader } from '../../../utils';
import { metrics, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { ElasticsearchInstrumentation } from '../../../../src/instrumentations/external/elasticsearch';

import {
  getTestSpans,
  setInstrumentation,
  exporter,
  registerProvider,
} from '../setup';

class EarlyLoadingElasticsearchInstrumentation extends ElasticsearchInstrumentation {
  override enable(): void {
    super.enable();
    require('@elastic/elasticsearch');
  }
}

const instrumentation = new EarlyLoadingElasticsearchInstrumentation();
registerProvider();
import { Client } from '@elastic/elasticsearch';
const { version: elasticsearchVersion } = createRequire(
  require.resolve('@elastic/elasticsearch')
)('./package.json') as { version: string };
const esMockUrl = 'http://localhost:9200';
const esNock = nock(esMockUrl);
const client = new Client({ node: esMockUrl, maxRetries: 0 });

describe('elasticsearch instrumentation', () => {
  before(() => {
    setInstrumentation(instrumentation);
    instrumentation.enable();

    // Handle Elasticsearch product check
    esNock
      .get('/')
      .reply(
        200,
        { version: { number: '7.14.0' } },
        { 'x-elastic-product': 'Elasticsearch' }
      );
  });

  beforeEach(() => {
    exporter.reset();
  });

  afterEach(() => {
    instrumentation.setConfig({});
  });

  after(() => {
    instrumentation.disable();
  });

  it('records stable index and search spans without capturing documents', async () => {
    instrumentation.setConfig({
      moduleVersionAttributeName: 'elasticsearch.version',
    });
    esNock.get('/the-simpsons/_search').reply(200, {});
    esNock.post('/the-simpsons/_doc').reply(200, {});

    await client.index({
      index: 'the-simpsons',
      type: '_doc',
      body: {
        character: 'Homer Simpson',
        quote: 'Doh!',
      },
    });

    await client.search({
      index: 'the-simpsons',
    });

    const spans = getTestSpans();
    assert.strictEqual(spans?.length, 2);
    for (const [i, operation, method, path] of [
      [0, 'index', 'POST', '/the-simpsons/_doc'],
      [1, 'search', 'GET', '/the-simpsons/_search'],
    ] as const) {
      assert.equal(spans[i].name, `${operation} the-simpsons`);
      assert.equal(spans[i].kind, SpanKind.CLIENT);
      assert.equal(spans[i].status.code, SpanStatusCode.UNSET);
      assert.deepEqual(spans[i].attributes, {
        'db.system.name': 'elasticsearch',
        'db.operation.name': operation,
        'db.collection.name': 'the-simpsons',
        'db.operation.parameter.index': 'the-simpsons',
        ...(i === 0 && { 'db.operation.parameter.type': '_doc' }),
        'server.address': 'localhost',
        'server.port': 9200,
        'network.peer.address': 'localhost',
        'network.peer.port': 9200,
        'db.response.status_code': '200',
        'elasticsearch.version': elasticsearchVersion,
        'http.request.method': method,
        'url.full': esMockUrl + path,
      });
    }
  });

  it('uses the REST endpoint identifier for namespaced client APIs', async () => {
    esNock.get('/_cluster/settings').reply(200, {});

    await client.cluster.getSettings();
    const spans = getTestSpans();

    assert.strictEqual(spans?.length, 1);
    assert.equal(spans[0].name, 'cluster.get_settings localhost:9200');
    assert.equal(
      spans[0].attributes['db.operation.name'],
      'cluster.get_settings'
    );
    assert.equal(spans[0].attributes['db.collection.name'], undefined);
    assert.equal(
      spans[0].attributes['url.full'],
      esMockUrl + '/_cluster/settings'
    );
  });

  it('records response codes, cloud metadata and low-cardinality durations for callbacks and promises', async () => {
    const reader = new TestMetricReader(AggregationTemporality.CUMULATIVE);
    const meters = new MeterProvider({ readers: [reader] });
    instrumentation.setMeterProvider(meters);
    try {
      esNock.get('/books/_doc/private-id').reply(
        404,
        { error: { type: 'not_found' } },
        {
          'X-Found-Handling-Cluster': 'books-cluster',
          'X-Found-Handling-Instance': 'node-1',
        }
      );
      const failure = await new Promise<Error>((resolve, reject) => {
        client.get({ index: 'books', type: '_doc', id: 'private-id' }, (err) =>
          err ? resolve(err) : reject(new Error('expected a 404'))
        );
      });
      const [span] = getTestSpans();
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.events.length, 1);
      assert.equal(span.attributes['db.response.status_code'], '404');
      assert.equal(span.attributes['error.type'], '404');
      assert.equal(span.attributes['db.operation.parameter.id'], 'private-id');
      assert.equal(span.attributes['db.namespace'], 'books-cluster');
      assert.equal(span.attributes['elasticsearch.node.name'], 'node-1');
      assert.equal(failure.name, 'ResponseError');

      esNock.post('/books/_search').reply(200, {});
      instrumentation.setConfig({
        dbStatementSerializer: () => 'sanitized search',
      });
      await client.search({
        index: 'books',
        body: { query: { match: { author: 'private-value' } } },
      });
      assert.equal(
        getTestSpans()[1].attributes['db.query.text'],
        'sanitized search'
      );
      const { resourceMetrics } = await reader.collect();
      const [metric] = resourceMetrics.scopeMetrics[0].metrics;
      assert.equal(metric.descriptor.name, 'db.client.operation.duration');
      assert.equal(metric.descriptor.unit, 's');
      assert.ok(metric.dataPointType === DataPointType.HISTOGRAM);
      assert.equal(metric.dataPoints.length, 2);
      for (const point of metric.dataPoints) {
        const failed = point.attributes['db.operation.name'] === 'get';
        assert.deepEqual(point.attributes, {
          'db.system.name': 'elasticsearch',
          'db.operation.name': failed ? 'get' : 'search',
          'db.collection.name': 'books',
          'server.address': 'localhost',
          'server.port': 9200,
          'db.response.status_code': failed ? '404' : '200',
          ...(failed && {
            'error.type': '404',
            'db.namespace': 'books-cluster',
          }),
        });
        assert.equal(point.value.count, 1);
        const [seconds, nanos] = getTestSpans()[failed ? 0 : 1].duration;
        assert.ok(Math.abs(point.value.sum! - (seconds + nanos / 1e9)) < 1e-9);
      }
    } finally {
      instrumentation.setMeterProvider(metrics.getMeterProvider());
      await meters.shutdown();
    }
  });

  it('keeps transport failures separate from database responses', async () => {
    esNock.get('/books/_search').replyWithError('connection failed');
    await assert.rejects(
      client.search({ index: 'books' }, { maxRetries: 0 }),
      /connection failed/
    );
    const [span] = getTestSpans();
    assert.equal(span.attributes['error.type'], 'ConnectionError');
    assert.equal(span.attributes['db.response.status_code'], undefined);
  });

  it('distinguishes the configured node list from the peer selected for the request', async () => {
    const nodes = ['http://elastic-b.test:9202', 'http://elastic-a.test:9201'];
    for (const node of nodes) {
      nock(node)
        .get('/')
        .reply(
          200,
          { version: { number: '7.14.0' } },
          { 'x-elastic-product': 'Elasticsearch' }
        );
      nock(node).get('/books/_search').reply(200, {});
    }
    const poolClient = new Client({ nodes, maxRetries: 0 });
    try {
      await poolClient.search({ index: 'books' });
      const [span] = getTestSpans();
      assert.equal(
        span.attributes['server.address'],
        'elastic-a.test:9201,elastic-b.test:9202'
      );
      assert.equal(span.attributes['server.port'], undefined);
      assert.ok(
        nodes.includes(
          `http://${span.attributes['network.peer.address']}:${span.attributes['network.peer.port']}`
        )
      );
    } finally {
      await poolClient.close();
    }
  });

  it('should not create spans when instrument disabled', async () => {
    esNock.get('/_cluster/settings').reply(200, {});

    instrumentation.disable();
    await client.cluster.getSettings();
    instrumentation.enable();
    const spans = getTestSpans();
    assert.strictEqual(spans?.length, 0);
  });
});
