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
import {
  Attributes,
  Histogram,
  Meter,
  Span,
  SpanKind,
  SpanStatusCode,
  Tracer,
  context,
  trace,
} from '@opentelemetry/api';
import {
  hrTime,
  hrTimeDuration,
  hrTimeToMilliseconds,
} from '@opentelemetry/core';
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_NAME,
  ATTR_DB_RESPONSE_STATUS_CODE,
  ATTR_DB_SYSTEM_NAME,
  ATTR_ERROR_TYPE,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  METRIC_DB_CLIENT_OPERATION_DURATION,
} from '@opentelemetry/semantic-conventions';

export function createDbDurationHistogram(meter: Meter) {
  return meter.createHistogram(METRIC_DB_CLIENT_OPERATION_DURATION, {
    description: 'Duration of database client operations.',
    unit: 's',
    advice: {
      explicitBucketBoundaries: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10],
    },
  });
}

function spanName(attributes: Attributes): string {
  const operation = attributes[ATTR_DB_OPERATION_NAME];
  let target =
    attributes[ATTR_DB_COLLECTION_NAME] ?? attributes[ATTR_DB_NAMESPACE];
  if (!target && attributes[ATTR_SERVER_ADDRESS]) {
    const address = String(attributes[ATTR_SERVER_ADDRESS]);
    const port = attributes[ATTR_SERVER_PORT];
    target =
      port === undefined
        ? address
        : `${address.includes(':') ? `[${address}]` : address}:${port}`;
  }
  return (
    [operation, target].filter(Boolean).join(' ') ||
    String(attributes[ATTR_DB_SYSTEM_NAME])
  );
}

export class DatabaseOperation {
  readonly span: Span;
  private readonly start = hrTime();
  private readonly parent = context.active();
  private ended = false;

  constructor(
    tracer: Tracer,
    private readonly duration: Histogram,
    private readonly attributes: Attributes
  ) {
    this.span = tracer.startSpan(
      spanName(attributes),
      {
        kind: SpanKind.CLIENT,
        startTime: this.start,
        attributes,
      },
      this.parent
    );
  }

  end(response: Attributes = {}, error?: unknown, hook?: () => void) {
    if (this.ended) return;
    this.ended = true;
    const end = hrTime();
    if (error !== undefined) {
      response[ATTR_ERROR_TYPE] ??=
        error instanceof Error && error.name ? error.name : '_OTHER';
      if (error instanceof Error) this.span.recordException(error);
    }
    const errorType = response[ATTR_ERROR_TYPE];
    if (errorType) {
      this.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : undefined,
      });
    }
    this.span.setAttributes(response);
    const attributes = { ...this.attributes, ...response };
    const name = spanName(attributes);
    if (name !== spanName(this.attributes)) this.span.updateName(name);
    hook?.();
    this.span.end(end);

    const dimensions: Attributes = {};
    for (const key of [
      ATTR_DB_SYSTEM_NAME,
      ATTR_DB_OPERATION_NAME,
      ATTR_DB_COLLECTION_NAME,
      ATTR_DB_NAMESPACE,
      ATTR_DB_RESPONSE_STATUS_CODE,
      ATTR_ERROR_TYPE,
      ATTR_SERVER_ADDRESS,
      ATTR_SERVER_PORT,
    ]) {
      if (attributes[key] !== undefined) dimensions[key] = attributes[key];
    }
    this.duration.record(
      hrTimeToMilliseconds(hrTimeDuration(this.start, end)) / 1000,
      dimensions,
      trace.setSpan(this.parent, this.span)
    );
  }
}
