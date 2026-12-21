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
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire, register } from 'node:module';

register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
const require = createRequire(import.meta.url);
const { SpanKind } = require('@opentelemetry/api');
const { isWrapped } = require('@opentelemetry/instrumentation');
const {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} = require('@opentelemetry/sdk-trace');
const {
  HttpDcInstrumentation,
} = require('../../../../src/instrumentations/httpdc/httpdc');
const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
const instrumentation = new HttpDcInstrumentation();
instrumentation.setTracerProvider(provider);

const http = await import('node:http');
const server = http.createServer((_request, response) => response.end());
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  async function check(module) {
    for (const method of ['get', 'request']) {
      exporter.reset();
      const req = module[method](`http://user:pass@127.0.0.1:${port}/`, {
        headers: { host: 'virtual.example' },
      });
      const received = once(req, 'response');
      if (method === 'request') req.end();
      const [response] = await received;
      response.resume();
      await once(response, 'end');
      const clients = exporter
        .getFinishedSpans()
        .filter((s) => s.kind === SpanKind.CLIENT);
      assert.equal(clients.length, 1);
      assert.equal(clients[0].attributes['server.port'], port);
      assert.equal(
        clients[0].attributes['url.full'],
        `http://REDACTED:REDACTED@127.0.0.1:${port}/`
      );
    }
  }
  await check(http.default);
  await check(http);
  await check(require('node:http'));
  instrumentation.disable();
  for (const name of ['request', 'get']) {
    assert.equal(isWrapped(http[name]), false);
    assert.equal(isWrapped(http.default[name]), false);
  }
  instrumentation.enable();
  await check(http);
} finally {
  instrumentation.disable();
  await new Promise((resolve) => server.close(resolve));
  await provider.shutdown();
}
