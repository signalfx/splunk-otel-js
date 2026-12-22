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
  diag,
  context,
  trace,
  Span,
  Histogram,
} from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import type * as elasticsearch from '@elastic/elasticsearch';
import { ElasticsearchInstrumentationConfig } from './types';
import {
  InstrumentationBase,
  InstrumentationModuleDefinition,
  InstrumentationNodeModuleDefinition,
  InstrumentationNodeModuleFile,
  safeExecuteInTheMiddle,
} from '@opentelemetry/instrumentation';
import { VERSION } from '../../../version';
import {
  ATTR_DB_QUERY_TEXT,
  ATTR_DB_SYSTEM_NAME,
} from '@opentelemetry/semantic-conventions';
import {
  createDbDurationHistogram,
  DatabaseOperation,
} from '../database-operation';
import {
  configuredServers,
  endpointName,
  getOperationAttributes,
  getResponseAttributes,
  normalizeArguments,
} from './utils';
import { ELASTICSEARCH_API_FILES } from './helpers';

export class ElasticsearchInstrumentation extends InstrumentationBase<ElasticsearchInstrumentationConfig> {
  static readonly component = '@elastic/elasticsearch';

  declare private duration: Histogram;
  private readonly serverAttributes = new WeakMap<object, Attributes>();
  // A module hook can set this while the base constructor enables instrumentation.
  declare private moduleVersion?: string;

  constructor(config: ElasticsearchInstrumentationConfig = {}) {
    super(
      'splunk-opentelemetry-instrumentation-elasticsearch',
      VERSION,
      config
    );
  }

  protected override _updateMetricInstruments() {
    this.duration = createDbDurationHistogram(this.meter);
  }

  protected init(): InstrumentationModuleDefinition {
    const apiModuleFiles = ELASTICSEARCH_API_FILES.map(
      ({ path, operationClassName }) =>
        new InstrumentationNodeModuleFile(
          `@elastic/elasticsearch/api/${path}`,
          ['>=5 <8'],
          (moduleExports, moduleVersion) => {
            diag.debug(
              `elasticsearch instrumentation: patch elasticsearch ${operationClassName}.`
            );
            this.moduleVersion = moduleVersion;

            const modulePrototypeKeys = Object.keys(moduleExports.prototype);
            if (modulePrototypeKeys.length > 0) {
              modulePrototypeKeys.forEach((functionName) => {
                this._wrap(
                  moduleExports.prototype,
                  functionName,
                  this.wrappedApiRequest(operationClassName, functionName)
                );
              });
              return moduleExports;
            }

            // For versions <= 7.9.0
            const instrumentation = this;
            return function (opts: unknown) {
              const module = moduleExports(opts);
              instrumentation.patchObject(operationClassName, module);
              return module;
            };
          },
          (moduleExports) => {
            diag.debug(`elasticsearch instrumentation: unpatch elasticsearch.`);

            const modulePrototypeKeys = Object.keys(moduleExports.prototype);
            if (modulePrototypeKeys.length > 0) {
              modulePrototypeKeys.forEach((functionName) => {
                this._unwrap(moduleExports.prototype, functionName);
              });
            }
          }
        )
    );

    // The client seeds the pool from its configuration before discovering or selecting
    // nodes. Older API namespaces expose only the selected connection on the response.
    const poolFiles = [
      'lib/pool/BaseConnectionPool.js',
      'lib/ConnectionPool.js',
    ].map(
      (path) =>
        new InstrumentationNodeModuleFile(
          `@elastic/elasticsearch/${path}`,
          ['>=5 <8'],
          (Pool) => {
            const instrumentation = this;
            this._wrap(
              Pool.prototype,
              'addConnection',
              (original) =>
                function (
                  this: {
                    connections:
                      | elasticsearch.Connection[]
                      | Map<string, elasticsearch.Connection>;
                  },
                  ...args: Parameters<typeof original>
                ) {
                  const initial =
                    (this.connections instanceof Map
                      ? this.connections.size
                      : this.connections.length) === 0;
                  const result = original.apply(this, args);
                  if (initial) {
                    const connections = Array.from(this.connections.values());
                    const attrs = configuredServers(
                      connections.map((c) => c.url)
                    );
                    instrumentation.serverAttributes.set(this, attrs);
                    for (const connection of connections)
                      instrumentation.serverAttributes.set(connection, attrs);
                  }
                  return result;
                }
            );
            return Pool;
          },
          (Pool) => this._unwrap(Pool.prototype, 'addConnection')
        )
    );
    return new InstrumentationNodeModuleDefinition(
      ElasticsearchInstrumentation.component,
      ['>=5 <8'],
      undefined,
      undefined,
      [...apiModuleFiles, ...poolFiles]
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private patchObject(operationClassName: string, object: any) {
    Object.keys(object).forEach((functionName) => {
      if (typeof object[functionName] === 'object') {
        this.patchObject(functionName, object[functionName]);
      } else {
        this._wrap(
          object,
          functionName,
          this.wrappedApiRequest(operationClassName, functionName)
        );
      }
    });
  }

  private wrappedApiRequest(apiClassName: string, functionName: string) {
    return (original: Function) => {
      const instrumentation = this;
      return function (
        this: { transport?: elasticsearch.Transport },
        ...args: unknown[]
      ) {
        if (!instrumentation.isEnabled()) {
          return original.apply(this, args);
        }

        const [params, options, originalCallback] = normalizeArguments(
          args[0],
          args[1],
          args[2]
        );
        const endpoint = endpointName(apiClassName, functionName);
        const pool = this?.transport?.connectionPool;
        const attributes: Attributes = {
          [ATTR_DB_SYSTEM_NAME]: 'elasticsearch',
          ...(pool && instrumentation.serverAttributes.get(pool)),
          ...getOperationAttributes(endpoint, params),
        };
        const { dbStatementSerializer, responseHook } =
          instrumentation.getConfig();
        if (dbStatementSerializer) {
          const text = safeExecuteInTheMiddle(
            () =>
              dbStatementSerializer(
                `${apiClassName}.${functionName}`,
                params,
                options
              ),
            (e) => {
              if (e)
                diag.error(
                  'elasticsearch instrumentation: dbStatementSerializer error',
                  e
                );
            },
            true
          );
          if (typeof text === 'string')
            attributes[ATTR_DB_QUERY_TEXT] = text.slice(0, 16384);
        }
        const operation = new DatabaseOperation(
          instrumentation.tracer,
          instrumentation.duration,
          attributes
        );
        const { span } = operation;
        instrumentation._addModuleVersionIfNeeded(span);

        function finish(
          err?: Error | null,
          result?: elasticsearch.ApiResponse
        ) {
          const response =
            result ??
            (err as { meta?: elasticsearch.ApiResponse } | undefined)?.meta;
          const connection = response?.meta?.connection;
          const responseAttributes = {
            ...(connection && instrumentation.serverAttributes.get(connection)),
            ...safeExecuteInTheMiddle(
              () => getResponseAttributes(response, params, endpoint),
              (e) => {
                if (e)
                  diag.debug(
                    'Could not read Elasticsearch response attributes',
                    e
                  );
              },
              true
            ),
          };
          operation.end(
            responseAttributes,
            err ?? undefined,
            !err && responseHook && result
              ? () =>
                  safeExecuteInTheMiddle(
                    () => responseHook(span, result),
                    (e) => {
                      if (e)
                        diag.error(
                          'elasticsearch instrumentation: responseHook error',
                          e
                        );
                    },
                    true
                  )
              : undefined
          );
        }

        try {
          if (originalCallback) {
            const wrappedCallback = function (
              this: unknown,
              err: Error,
              result: elasticsearch.ApiResponse
            ) {
              finish(err, result);
              return originalCallback.call(this, err, result);
            };
            return instrumentation._callOriginalFunction(span, () =>
              original.call(this, params, options, wrappedCallback)
            );
          }
          const promise = instrumentation._callOriginalFunction(span, () =>
            original.apply(this, args)
          );
          promise.then(
            (result: elasticsearch.ApiResponse) => finish(undefined, result),
            (err: Error) => finish(err)
          );
          return promise;
        } catch (error) {
          operation.end({}, error);
          throw error;
        }
      };
    };
  }

  private _callOriginalFunction<T>(
    span: Span,
    originalFunction: (...args: unknown[]) => T
  ): T {
    if (this._config?.suppressInternalInstrumentation) {
      return context.with(suppressTracing(context.active()), originalFunction);
    } else {
      const activeContextWithSpan = trace.setSpan(context.active(), span);
      return context.with(activeContextWithSpan, originalFunction);
    }
  }

  private _addModuleVersionIfNeeded(span: Span) {
    if (this.moduleVersion === undefined) {
      return;
    }

    if (this._config.moduleVersionAttributeName) {
      span.setAttribute(
        this._config.moduleVersionAttributeName,
        this.moduleVersion
      );
    }
  }
}
