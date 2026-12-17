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
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import {
  context,
  diag,
  Span,
  SpanKind,
  SpanStatusCode,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { RPCType, setRPCMetadata } from '@opentelemetry/core';
import * as utils from '../../../src/instrumentations/httpdc/utils';

function clientRequest(overrides: Partial<ClientRequest> = {}): ClientRequest {
  return {
    method: 'GET',
    host: 'example.com',
    protocol: 'http:',
    path: '/',
    getHeader: () => undefined,
    ...overrides,
  } as ClientRequest;
}

function incomingRequest(
  overrides: Partial<IncomingMessage> = {}
): IncomingMessage {
  return {
    method: 'GET',
    url: '/',
    httpVersion: '1.1',
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    ...overrides,
  } as IncomingMessage;
}

describe('HTTP semantic conventions', () => {
  it('uses the request destination before a socket is assigned', () => {
    const req = clientRequest({
      path: '/orders?view=open',
      getHeader: () => undefined,
    });
    for (const [protocol, port, authority] of [
      ['http:', 80, 'example.com'],
      ['https:', 443, 'example.com'],
      ['http:', 443, 'example.com:443'],
      ['https:', 80, 'example.com:80'],
    ] as const) {
      req.protocol = protocol;
      const attrs = utils.getOutgoingRequestAttributes(req, {
        port: String(port),
      });
      assert.equal(attrs['server.address'], 'example.com');
      assert.equal(attrs['server.port'], port);
      assert.equal(
        attrs['url.full'],
        `${protocol}//${authority}/orders?view=open`
      );
    }
  });

  it('handles IPv6, URL overloads, and an overridden Host header', () => {
    const args = [new URL('http://[::1]:8000'), { port: 8080 }];
    const req = clientRequest({
      host: '::1',
      getHeader: (name) =>
        name === 'host' ? 'virtual.example:123' : undefined,
    });
    const attrs = utils.getOutgoingRequestAttributes(
      req,
      utils.getClientRequestOptions(args)
    );
    assert.equal(attrs['server.address'], '::1');
    assert.equal(attrs['server.port'], 8080);
    assert.equal(attrs['url.full'], 'http://[::1]:8080/');
    const direct = utils.getOutgoingRequestAttributes(
      clientRequest({
        host: '::1',
        getHeader: (name) => (name === 'host' ? '[::1]:8000' : undefined),
      }),
      undefined
    );
    assert.equal(direct['url.full'], 'http://[::1]:8000/');
  });

  it('only adds redacted URL credentials when the caller supplied credentials', () => {
    const req = clientRequest({
      getHeader: (name) =>
        name === 'authorization' ? 'Bearer example' : undefined,
    });
    const attrs = utils.getOutgoingRequestAttributes(req, {});
    assert.equal(attrs['url.full'], 'http://example.com/');
    const options = utils.getClientRequestOptions([
      'http://user:pass@example.com/',
    ]);
    assert.equal(
      utils.getOutgoingRequestAttributes(req, options)['url.full'],
      'http://REDACTED:REDACTED@example.com/'
    );
  });

  it('normalizes known and unknown methods and detects synthetic traffic on opt-in', () => {
    for (const [method, expected] of [
      ['post', 'POST'],
      ['QUERY', 'QUERY'],
      ['PROPFIND', '_OTHER'],
    ]) {
      const req = clientRequest({
        getHeader: (name) => (name === 'user-agent' ? 'Googlebot' : undefined),
      });
      const attrs = utils.getOutgoingRequestAttributes(
        req,
        { method },
        undefined,
        true
      );
      assert.equal(attrs['http.request.method'], expected);
      assert.equal(
        attrs['http.request.method_original'],
        method !== expected ? method : undefined
      );
      assert.equal(attrs['user_agent.original'], 'Googlebot');
      assert.equal(attrs['user_agent.synthetic.type'], 'bot');
    }
    const req = incomingRequest({ headers: { 'user-agent': 'AlwaysOn' } });
    assert.equal(
      utils.getIncomingRequestAttributes(req, {}, diag)[
        'user_agent.synthetic.type'
      ],
      undefined
    );
    assert.equal(
      utils.getIncomingRequestAttributes(
        req,
        { enableSyntheticSourceDetection: true },
        diag
      )['user_agent.synthetic.type'],
      'test'
    );
  });

  it('separates the server path and redacts query values with the server policy', () => {
    const req = incomingRequest({
      url: '/a/b?sig=&sig=abc&X-Amz-Signature=secret&view=a?b',
    });
    const attrs = utils.getIncomingRequestAttributes(req, {}, diag);
    assert.equal(attrs['url.path'], '/a/b');
    assert.equal(
      attrs['url.query'],
      'sig=REDACTED&X-Amz-Signature=REDACTED&view=a%3Fb'
    );
    assert.equal(attrs['url.full'], undefined);
    assert.equal(attrs['http.route'], undefined);
    req.url = '/a/b';
    assert.equal(
      utils.getIncomingRequestAttributes(req, {}, diag)['url.query'],
      undefined
    );
  });

  it('handles forwarded addresses, IPv6 and missing host information', () => {
    for (const [headers, expected] of [
      [{ forwarded: 'for="192.0.2.1:8000"' }, '192.0.2.1'],
      [
        { 'x-forwarded-for': ' [2001:db8::1]:8080, 198.51.100.1' },
        '2001:db8::1',
      ],
      [{}, '127.0.0.1'],
    ] as const) {
      assert.equal(
        utils.getRemoteClientAddress(incomingRequest({ headers })),
        expected
      );
    }
    const req = incomingRequest({ headers: { forwarded: 'host=example.com' } });
    const attrs = utils.getIncomingRequestAttributes(req, {}, diag);
    assert.equal(attrs['server.address'], 'example.com');
    assert.equal(attrs['server.port'], undefined);
  });

  it('derives response status and error.type separately for clients and servers', () => {
    for (const [status, clientError, serverError] of [
      [200, false, false],
      [308, false, false],
      [404, true, false],
      [503, true, true],
    ] as const) {
      const client = utils.getOutgoingResponseMetricAttributes({
        statusCode: status,
      } as IncomingMessage);
      const server = utils.getIncomingRequestAttributesOnResponse({
        headersSent: true,
        statusCode: status,
      } as ServerResponse);
      for (const [kind, attrs, isError] of [
        [SpanKind.CLIENT, client, clientError],
        [SpanKind.SERVER, server, serverError],
      ] as const) {
        assert.equal(
          utils.parseResponseStatus(kind, status),
          isError ? SpanStatusCode.ERROR : SpanStatusCode.UNSET
        );
        assert.equal(attrs['http.response.status_code'], status);
        assert.equal(attrs['error.type'], isError ? String(status) : undefined);
      }
    }
    assert.deepEqual(
      utils.getOutgoingResponseMetricAttributes({} as IncomingMessage),
      {}
    );
  });

  it('includes an available route on completion', () => {
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    try {
      const ctx = setRPCMetadata(context.active(), {
        type: RPCType.HTTP,
        route: '/user/:id',
        span: {} as Span,
      });
      context.with(ctx, () => {
        assert.deepEqual(
          utils.getIncomingRequestAttributesOnResponse({
            headersSent: true,
            statusCode: 200,
          } as ServerResponse),
          {
            'http.response.status_code': 200,
            'http.route': '/user/:id',
          }
        );
      });
    } finally {
      context.disable();
    }
  });

  it('records exceptions and their type', (t) => {
    const span = {
      setAttribute: t.mock.fn(),
      setStatus: t.mock.fn(),
      recordException: t.mock.fn(),
    };
    const error = new TypeError('test error');
    utils.setSpanWithError(span as unknown as Span, error);
    assert.deepEqual(
      span.setAttribute.mock.calls.map((c) => c.arguments),
      [['error.type', 'TypeError']]
    );
    assert.deepEqual(span.setStatus.mock.calls[0].arguments, [
      { code: SpanStatusCode.ERROR, message: 'test error' },
    ]);
    assert.deepEqual(span.recordException.mock.calls[0].arguments, [error]);
  });

  it('captures configured headers with lowercase names, hyphens and string arrays', () => {
    const capture = utils.headerCapture('response', [
      'X-List',
      'Content-Length',
      'x-list',
      'Origin',
      'Absent',
    ]);
    const headers = {
      'x-list': ['one', 'two'],
      'content-length': 42,
      origin: 'example.com',
    };
    assert.deepEqual(
      capture((name) => headers[name as keyof typeof headers]),
      {
        'http.response.header.x-list': ['one', 'two'],
        'http.response.header.content-length': ['42'],
        'http.response.header.origin': ['example.com'],
      }
    );
  });
});
