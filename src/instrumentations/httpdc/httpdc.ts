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
  Context,
  context,
  propagation,
  ROOT_CONTEXT,
  Span,
  SpanKind,
  SpanOptions,
  SpanStatusCode,
  trace,
  Attributes,
  Histogram,
  ValueType,
  INVALID_SPAN_CONTEXT,
} from '@opentelemetry/api';
import {
  RPCType,
  setRPCMetadata,
  isTracingSuppressed,
  hrTimeToMilliseconds,
  hrTimeDuration,
  hrTime,
} from '@opentelemetry/core';
import { HttpDcInstrumentationConfig } from './types';
import { SpanDetails } from './internal-types';
import type * as http from 'http';
import { VERSION } from '../../version';
import {
  InstrumentationBase,
  InstrumentationNodeModuleDefinition,
  safeExecuteInTheMiddle,
  readDeclarativeConfig,
} from '@opentelemetry/instrumentation';
import type { ConfigProvider } from '@opentelemetry/api-config';
import { errorMonitor } from 'events';
import {
  ATTR_ERROR_TYPE,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_HTTP_ROUTE,
  ATTR_NETWORK_PROTOCOL_VERSION,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ATTR_URL_SCHEME,
  METRIC_HTTP_CLIENT_REQUEST_DURATION,
  METRIC_HTTP_SERVER_REQUEST_DURATION,
  ATTR_NETWORK_PEER_ADDRESS,
  ATTR_NETWORK_PEER_PORT,
} from '@opentelemetry/semantic-conventions';
import {
  getIncomingRequestAttributes,
  getIncomingRequestAttributesOnResponse,
  getOutgoingResponseMetricAttributes,
  getClientRequestOptions,
  getClientErrorMetricAttributes,
  getOutgoingRequestAttributes,
  headerCapture,
  parseResponseStatus,
  setSpanWithError,
} from './utils';
import { Http, Https } from './internal-types';
import * as diagnostics_channel from 'node:diagnostics_channel';

const INSTRUMENTATION_SYMBOL = Symbol.for('HTTPDC_INSTRUMENTATION');

type WithInstrumentation = {
  [INSTRUMENTATION_SYMBOL]?: SpanDetails;
};
type TracedServerResponse = http.ServerResponse & {
  [INSTRUMENTATION_SYMBOL]?: SpanDetails & { requestContext: Context };
};
type TracedClientRequest = http.ClientRequest & {
  [INSTRUMENTATION_SYMBOL]?: SpanDetails & { responseReceived?: boolean };
};

/**
 * `node:http` and `node:https` instrumentation for OpenTelemetry
 */
export class HttpDcInstrumentation extends InstrumentationBase<HttpDcInstrumentationConfig> {
  private _headerCapture;
  declare private _httpServerDurationHistogram: Histogram;
  declare private _httpClientDurationHistogram: Histogram;
  // Node publishes http.client.request.created synchronously inside request/get.
  private _clientRequestArgs?: unknown[];

  constructor(config: HttpDcInstrumentationConfig = {}) {
    super('@opentelemetry/instrumentation-httpdc', VERSION, config);
    this._headerCapture = this._createHeaderCapture();
  }

  protected override _updateMetricInstruments() {
    this._httpServerDurationHistogram = this.meter.createHistogram(
      METRIC_HTTP_SERVER_REQUEST_DURATION,
      {
        description: 'Duration of HTTP server requests.',
        unit: 's',
        valueType: ValueType.DOUBLE,
        advice: {
          explicitBucketBoundaries: [
            0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5,
            7.5, 10,
          ],
        },
      }
    );
    this._httpClientDurationHistogram = this.meter.createHistogram(
      METRIC_HTTP_CLIENT_REQUEST_DURATION,
      {
        description: 'Duration of HTTP client requests.',
        unit: 's',
        valueType: ValueType.DOUBLE,
        advice: {
          explicitBucketBoundaries: [
            0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5,
            7.5, 10,
          ],
        },
      }
    );
  }

  setConfigProvider(configProvider: ConfigProvider): void {
    const config = readDeclarativeConfig<HttpDcInstrumentationConfig>({
      configProvider,
      instrumentationName: this.instrumentationName,
      generalDomains: ['http'],
      currentConfig: { ...this.getConfig() },
      diag: this._diag,
      reader: (own, general) => ({
        disableIncomingRequestInstrumentation: own.getBoolean(
          'disable_incoming_request_instrumentation'
        ),
        disableOutgoingRequestInstrumentation: own.getBoolean(
          'disable_outgoing_request_instrumentation'
        ),
        requireParentforIncomingSpans: own.getBoolean(
          'require_parent_for_incoming_spans'
        ),
        requireParentforOutgoingSpans: own.getBoolean(
          'require_parent_for_outgoing_spans'
        ),
        enableSyntheticSourceDetection: own.getBoolean(
          'enable_synthetic_source_detection'
        ),
        redactedQueryParams: own.getStringArray('redacted_query_params'),
        redactedQueryParamsServer: own.getStringArray(
          'redacted_query_params_server'
        ),
        headersToSpanAttributes: {
          client: {
            requestHeaders: general.getStringArray(
              'http.client.request_captured_headers'
            ),
            responseHeaders: general.getStringArray(
              'http.client.response_captured_headers'
            ),
          },
          server: {
            requestHeaders: general.getStringArray(
              'http.server.request_captured_headers'
            ),
            responseHeaders: general.getStringArray(
              'http.server.response_captured_headers'
            ),
          },
        },
      }),
    });
    if (Object.keys(config).length)
      this.setConfig({ ...this.getConfig(), ...config });
  }

  override setConfig(config: HttpDcInstrumentationConfig = {}): void {
    super.setConfig(config);
    this._headerCapture = this._createHeaderCapture();
  }

  private _wrapClientRequest(protocol: 'http:' | 'https:') {
    const instrumentation = this;
    return (original: Function) =>
      function patchedRequest(this: unknown, ...args: unknown[]) {
        const previous = instrumentation._clientRequestArgs;
        instrumentation._clientRequestArgs = args;
        const start = hrTime();
        try {
          return original.apply(this, args);
        } catch (error) {
          if (error instanceof Error) {
            const duration =
              hrTimeToMilliseconds(hrTimeDuration(start, hrTime())) / 1000;
            // Preserve the application error even when its options contain throwing getters.
            const attributes = safeExecuteInTheMiddle(
              () => getClientErrorMetricAttributes(args, protocol, error),
              () => {},
              true
            );
            instrumentation._httpClientDurationHistogram.record(
              duration,
              attributes ?? { [ATTR_ERROR_TYPE]: error.name }
            );
          }
          throw error;
        } finally {
          instrumentation._clientRequestArgs = previous;
        }
      };
  }

  init(): InstrumentationNodeModuleDefinition[] {
    diagnostics_channel.subscribe(
      'http.server.request.start',
      this._httpServerRequestStart.bind(this)
    );

    diagnostics_channel.subscribe(
      'http.server.response.finish',
      this._httpServerResponseFinished.bind(this)
    );

    diagnostics_channel.subscribe(
      'http.client.request.created',
      this._httpClientRequestCreated.bind(this)
    );

    diagnostics_channel.subscribe(
      'http.client.request.error',
      this._httpClientRequestError.bind(this)
    );

    diagnostics_channel.subscribe(
      'http.client.response.finish',
      this._httpClientResponseFinished.bind(this)
    );

    return [
      this._getHttpInstrumentation('http'),
      this._getHttpInstrumentation('https'),
    ];
  }

  private _getHttpInstrumentation(moduleName: 'http' | 'https') {
    type HttpModule = Http | Https;
    let patched: HttpModule | undefined;
    let namespace: HttpModule | undefined;
    // import-in-the-middle exposes the named exports through a proxy. The
    // default export is the same object returned by CommonJS require().
    function syncNamedExports() {
      if (!namespace || !patched) return;
      for (const name of ['request', 'get'] as const) {
        Object.defineProperty(namespace, name, { value: patched[name] });
      }
    }

    return new InstrumentationNodeModuleDefinition(
      moduleName,
      ['*'],
      (moduleExports: HttpModule & { default?: HttpModule }) => {
        if (moduleExports.default) namespace = moduleExports;
        if (!patched) {
          patched = moduleExports.default ?? moduleExports;
          this._wrap(
            patched.Server.prototype,
            'emit',
            this._getPatchServerEmit()
          );
          const wrapRequest = this._wrapClientRequest(`${moduleName}:`);
          this._wrap(patched, 'request', wrapRequest);
          this._wrap(patched, 'get', wrapRequest);
        }
        syncNamedExports();
        return moduleExports;
      },
      () => {
        if (!patched) return;
        this._unwrap(patched.Server.prototype, 'emit');
        this._unwrap(patched, 'request');
        this._unwrap(patched, 'get');
        syncNamedExports();
        patched = undefined;
      }
    );
  }

  private _getPatchServerEmit() {
    return (original: (event: string, ...args: unknown[]) => boolean) => {
      return function patchedEmit(
        this: unknown,
        event: string,
        ...args: unknown[]
      ) {
        if (event !== 'request') {
          return original.apply(this, [event, ...args]);
        }

        const response = args[1] as TracedServerResponse;

        const spanDetails = response[INSTRUMENTATION_SYMBOL];

        if (spanDetails?.span === undefined) {
          return original.apply(this, [event, ...args]);
        }

        return context.with(spanDetails.requestContext, () => {
          context.bind(
            spanDetails.requestContext,
            args[0] as http.IncomingMessage
          );
          context.bind(spanDetails.requestContext, response);
          return original.apply(this, [event, ...args]);
        });
      };
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _httpServerRequestStart(message: any) {
    if (!this.isEnabled()) {
      return;
    }

    const request = message.request as http.IncomingMessage;
    const response = message.response as TracedServerResponse;

    const config = this.getConfig();

    if (config.disableIncomingRequestInstrumentation) return;
    const ignoreIncomingRequestHook = config.ignoreIncomingRequestHook;
    if (ignoreIncomingRequestHook !== undefined) {
      if (
        safeExecuteInTheMiddle(
          () => ignoreIncomingRequestHook(request),
          (e: unknown) => {
            if (e !== null) {
              this._diag.error('caught ignoreIncomingRequestHook error: ', e);
            }
          },
          true
        )
      ) {
        return;
      }
    }

    let hookAttributes: Attributes | undefined;

    if (config.startIncomingSpanHook !== undefined) {
      hookAttributes = this._callStartSpanHook(
        request,
        config.startIncomingSpanHook
      );
    }

    const spanAttributes = getIncomingRequestAttributes(
      request,
      {
        hookAttributes,
        redactedQueryParamsServer: config.redactedQueryParamsServer,
        enableSyntheticSourceDetection:
          config.enableSyntheticSourceDetection || false,
      },
      this._diag
    );

    Object.assign(
      spanAttributes,
      this._headerCapture.server.captureRequestHeaders(
        (header) => request.headers[header]
      )
    );

    const spanOptions: SpanOptions = {
      kind: SpanKind.SERVER,
      attributes: spanAttributes,
    };
    const startTime = hrTime();
    const metricAttributes: Attributes = {
      [ATTR_HTTP_REQUEST_METHOD]: spanAttributes[ATTR_HTTP_REQUEST_METHOD],
      [ATTR_URL_SCHEME]: spanAttributes[ATTR_URL_SCHEME],
    };
    if (spanAttributes[ATTR_NETWORK_PROTOCOL_VERSION]) {
      metricAttributes[ATTR_NETWORK_PROTOCOL_VERSION] =
        spanAttributes[ATTR_NETWORK_PROTOCOL_VERSION];
    }

    const headers = request.headers;
    const method = request.method || 'GET';

    const ctx = propagation.extract(ROOT_CONTEXT, headers);
    const span = this._startHttpSpan(method, spanOptions, ctx);
    const requestContext = setRPCMetadata(trace.setSpan(ctx, span), {
      type: RPCType.HTTP,
      span,
    });
    const details = {
      span,
      spanKind: SpanKind.SERVER,
      startTime,
      metricAttributes,
      requestContext,
    };
    response[INSTRUMENTATION_SYMBOL] = details;
    response.once(errorMonitor, (error: Error) =>
      this._endWithError(response, error)
    );
    // Node omits http.server.response.finish when the connection closes early.
    response.once('close', () => {
      if (response[INSTRUMENTATION_SYMBOL]) {
        this._onServerResponseFinish(request, response, details);
      }
    });

    this._callRequestHook(span, request);
    this._callResponseHook(span, response);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _httpServerResponseFinished(message: any) {
    if (!this.isEnabled()) {
      return;
    }

    const response = message.response as TracedServerResponse;
    const spanDetails = response[INSTRUMENTATION_SYMBOL];

    if (spanDetails?.span !== undefined) {
      const request = message.request as http.IncomingMessage;
      this._onServerResponseFinish(request, response, spanDetails);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _httpClientRequestCreated(message: any) {
    if (!this.isEnabled()) {
      return;
    }

    const args = this._clientRequestArgs;
    this._clientRequestArgs = undefined;
    const parentContext = context.active();

    if (isTracingSuppressed(parentContext)) {
      return;
    }

    const request = message.request as TracedClientRequest;

    const config = this.getConfig();
    if (config.disableOutgoingRequestInstrumentation) return;
    const ignoreOutgoingRequestHook = config.ignoreOutgoingRequestHook;
    if (ignoreOutgoingRequestHook !== undefined) {
      if (
        safeExecuteInTheMiddle(
          () => ignoreOutgoingRequestHook(request),
          (e: unknown) => {
            if (e !== null) {
              this._diag.error('caught ignoreOutgoingRequestHook error: ', e);
            }
          },
          true
        )
      ) {
        return;
      }
    }
    const attributes = getOutgoingRequestAttributes(
      request,
      args &&
        safeExecuteInTheMiddle(
          () => getClientRequestOptions(args),
          () => {},
          true
        ),
      config.redactedQueryParams,
      config.enableSyntheticSourceDetection || false
    );

    if (config.startOutgoingSpanHook !== undefined) {
      const hookAttributes = this._callStartSpanHook(
        request,
        config.startOutgoingSpanHook
      );
      Object.assign(attributes, hookAttributes);
    }

    const startTime = hrTime();
    const metricAttributes: Attributes = {
      [ATTR_HTTP_REQUEST_METHOD]: attributes[ATTR_HTTP_REQUEST_METHOD],
      [ATTR_SERVER_ADDRESS]: attributes[ATTR_SERVER_ADDRESS],
      [ATTR_SERVER_PORT]: attributes[ATTR_SERVER_PORT],
    };
    if (attributes[ATTR_HTTP_RESPONSE_STATUS_CODE]) {
      metricAttributes[ATTR_HTTP_RESPONSE_STATUS_CODE] =
        attributes[ATTR_HTTP_RESPONSE_STATUS_CODE];
    }
    if (attributes[ATTR_NETWORK_PROTOCOL_VERSION]) {
      metricAttributes[ATTR_NETWORK_PROTOCOL_VERSION] =
        attributes[ATTR_NETWORK_PROTOCOL_VERSION];
    }

    const spanOptions: SpanOptions = {
      kind: SpanKind.CLIENT,
      attributes,
    };

    const span = this._startHttpSpan(
      request.method,
      spanOptions,
      parentContext
    );

    this._callRequestHook(span, request);

    request[INSTRUMENTATION_SYMBOL] = {
      span,
      spanKind: SpanKind.CLIENT,
      startTime,
      metricAttributes,
    };

    request.once('close', () => {
      if (!request[INSTRUMENTATION_SYMBOL]?.responseReceived)
        this._closeHttpSpan(request);
    });

    const requestContext = trace.setSpan(parentContext, span);
    context.bind(parentContext, request);

    propagation.inject(requestContext, request, {
      set: (req, key, value) => {
        req.setHeader(key, value);
      },
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _httpClientRequestError(message: any) {
    if (!this.isEnabled()) {
      return;
    }
    const request = message.request as TracedClientRequest;
    this._endWithError(request, message.error);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _httpClientResponseFinished(message: any) {
    if (!this.isEnabled()) {
      return;
    }
    const req = message.request as TracedClientRequest;
    const spanDetails = req[INSTRUMENTATION_SYMBOL];

    if (spanDetails?.span === undefined) {
      return;
    }

    const span = spanDetails.span;
    const response = message.response as http.IncomingMessage;
    // This channel fires at headers. The IncomingMessage owns completion from here.
    spanDetails.responseReceived = true;

    const attributes = getOutgoingResponseMetricAttributes(response);
    Object.assign(spanDetails.metricAttributes, attributes);
    span.setAttributes(attributes);
    if (response.socket) {
      span.setAttributes({
        [ATTR_NETWORK_PEER_ADDRESS]: response.socket.remoteAddress,
        [ATTR_NETWORK_PEER_PORT]: response.socket.remotePort,
      });
    }
    this._callResponseHook(span, response);
    span.setAttributes(
      this._headerCapture.client.captureRequestHeaders((header) =>
        req.getHeader(header)
      )
    );
    span.setAttributes(
      this._headerCapture.client.captureResponseHeaders(
        (header) => response.headers[header]
      )
    );

    context.bind(context.active(), response);
    response.once(errorMonitor, (error: Error) =>
      this._endWithError(req, error)
    );
    response.once('end', () => {
      if (!req[INSTRUMENTATION_SYMBOL]) return;
      span.setStatus({
        code: parseResponseStatus(SpanKind.CLIENT, response.statusCode),
      });
      this._applyCustomAttributes(span, req, response);
      this._closeHttpSpan(req);
    });
    response.once('close', () => this._closeHttpSpan(req));
  }

  private _onServerResponseFinish(
    request: http.IncomingMessage,
    response: TracedServerResponse,
    spanDetails: SpanDetails & { requestContext: Context }
  ) {
    const { span, metricAttributes } = spanDetails;
    const attributes = getIncomingRequestAttributesOnResponse(
      response,
      spanDetails.requestContext
    );
    if (!response.writableFinished)
      attributes[ATTR_ERROR_TYPE] ??= 'ERR_STREAM_PREMATURE_CLOSE';
    Object.assign(metricAttributes, attributes);
    span.setAttributes(
      this._headerCapture.server.captureResponseHeaders((header) =>
        response.getHeader(header)
      )
    );
    span.setAttributes(attributes).setStatus({
      code: response.writableFinished
        ? parseResponseStatus(SpanKind.SERVER, response.statusCode)
        : SpanStatusCode.ERROR,
    });

    const route = attributes[ATTR_HTTP_ROUTE];
    if (route) {
      span.updateName(`${request.method || 'GET'} ${route}`);
    }

    this._applyCustomAttributes(span, request, response);
    this._closeHttpSpan(response);
  }

  private _applyCustomAttributes(
    span: Span,
    request: http.ClientRequest | http.IncomingMessage,
    response: http.IncomingMessage | http.ServerResponse
  ) {
    const applyCustomAttributesOnSpan =
      this.getConfig().applyCustomAttributesOnSpan;
    if (applyCustomAttributesOnSpan !== undefined) {
      safeExecuteInTheMiddle(
        () => applyCustomAttributesOnSpan(span, request, response),
        () => {},
        true
      );
    }
  }

  private _endWithError(traced: WithInstrumentation, error: Error) {
    const details = traced[INSTRUMENTATION_SYMBOL];
    if (!details) return;
    details.metricAttributes[ATTR_ERROR_TYPE] = error.name;
    setSpanWithError(details.span, error);
    this._closeHttpSpan(traced);
  }

  private _startHttpSpan(
    name: string,
    options: SpanOptions,
    ctx = context.active()
  ) {
    /*
     * If a parent is required but not present, we use a `NoopSpan` to still
     * propagate context without recording it.
     */
    const requireParent =
      options.kind === SpanKind.CLIENT
        ? this.getConfig().requireParentforOutgoingSpans
        : this.getConfig().requireParentforIncomingSpans;

    let span: Span;
    const currentSpan = trace.getSpan(ctx);

    if (requireParent === true && currentSpan === undefined) {
      span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    } else if (requireParent === true && currentSpan?.spanContext().isRemote) {
      span = currentSpan;
    } else {
      span = this.tracer.startSpan(name, options, ctx);
    }
    return span;
  }

  private _closeHttpSpan(traced: WithInstrumentation) {
    const spanDetails = traced[INSTRUMENTATION_SYMBOL];

    if (!spanDetails) {
      return;
    }

    delete traced[INSTRUMENTATION_SYMBOL];
    const { span, spanKind, startTime, metricAttributes } = spanDetails;
    span.end();
    const duration =
      hrTimeToMilliseconds(hrTimeDuration(startTime, hrTime())) / 1000;
    const histogram =
      spanKind === SpanKind.SERVER
        ? this._httpServerDurationHistogram
        : this._httpClientDurationHistogram;
    histogram.record(duration, metricAttributes);
  }

  private _callResponseHook(
    span: Span,
    response: http.IncomingMessage | http.ServerResponse
  ) {
    const hook = this.getConfig().responseHook;
    if (hook === undefined) {
      return;
    }
    safeExecuteInTheMiddle(
      () => hook(span, response),
      () => {},
      true
    );
  }

  private _callRequestHook(
    span: Span,
    request: http.ClientRequest | http.IncomingMessage
  ) {
    const hook = this.getConfig().requestHook;
    if (hook === undefined) {
      return;
    }
    safeExecuteInTheMiddle(
      () => hook(span, request),
      () => {},
      true
    );
  }

  private _callStartSpanHook(
    request: http.IncomingMessage | http.RequestOptions,
    hookFunc: Function
  ) {
    return safeExecuteInTheMiddle(
      () => hookFunc(request),
      () => {},
      true
    );
  }

  private _createHeaderCapture() {
    const config = this.getConfig();

    return {
      client: {
        captureRequestHeaders: headerCapture(
          'request',
          config.headersToSpanAttributes?.client?.requestHeaders ?? []
        ),
        captureResponseHeaders: headerCapture(
          'response',
          config.headersToSpanAttributes?.client?.responseHeaders ?? []
        ),
      },
      server: {
        captureRequestHeaders: headerCapture(
          'request',
          config.headersToSpanAttributes?.server?.requestHeaders ?? []
        ),
        captureResponseHeaders: headerCapture(
          'response',
          config.headersToSpanAttributes?.server?.responseHeaders ?? []
        ),
      },
    };
  }
}
