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
import {
  Histogram,
  Attributes,
  diag,
  trace,
  context,
} from '@opentelemetry/api';
import {
  ATTR_DB_SYSTEM_NAME,
  ATTR_DB_QUERY_TEXT,
} from '@opentelemetry/semantic-conventions';
import {
  createDbDurationHistogram,
  DatabaseOperation,
} from '../database-operation';
import { VERSION } from '../../../version';
import type * as neo4j from 'neo4j-driver';
import {
  InstrumentationBase,
  InstrumentationModuleDefinition,
  InstrumentationNodeModuleFile,
  InstrumentationNodeModuleDefinition,
  isWrapped,
  safeExecuteInTheMiddle,
} from '@opentelemetry/instrumentation';
import { Neo4jInstrumentationConfig } from './types';
import {
  getErrorAttributes,
  getQueryText,
  getSessionAttributes,
  getSummaryAttributes,
  RunTarget,
} from './utils';

type RunArgs =
  | Parameters<neo4j.Session['run']>
  | Parameters<neo4j.Transaction['run']>;

export class Neo4jInstrumentation extends InstrumentationBase<Neo4jInstrumentationConfig> {
  declare private duration: Histogram;

  protected override _updateMetricInstruments() {
    this.duration = createDbDurationHistogram(this.meter);
  }

  constructor(config: Neo4jInstrumentationConfig = {}) {
    super('splunk-opentelemetry-instrumentation-neo4j', VERSION, config);
  }

  protected init(): InstrumentationModuleDefinition[] {
    return [
      this.getModuleDefinition('neo4j-driver-core', ['>=4.3.0 <6']),
      this.getModuleDefinition('neo4j-driver', ['>=4.0.0 <4.3.0']),
    ];
  }

  private getModuleDefinition(
    name: string,
    supportedVersions: string[]
  ): InstrumentationNodeModuleDefinition {
    const apiModuleFiles = ['session', 'transaction'].map(
      (file) =>
        new InstrumentationNodeModuleFile(
          `${name}/lib/${file}.js`,
          supportedVersions,
          (moduleExports) => {
            if (isWrapped(moduleExports.default.prototype.run)) {
              this._unwrap(moduleExports.default.prototype, 'run');
            }

            this.patchSessionOrTransaction(moduleExports);

            return moduleExports;
          },
          (moduleExports) => {
            if (isWrapped(moduleExports.default.prototype.run)) {
              this._unwrap(moduleExports.default.prototype, 'run');
            }
          }
        )
    );

    const module = new InstrumentationNodeModuleDefinition(
      name,
      supportedVersions,
      undefined,
      undefined,
      apiModuleFiles
    );

    return module;
  }

  private patchSessionOrTransaction(fileExport: {
    default: () => neo4j.Session | neo4j.Transaction;
  }) {
    const self = this;
    this._wrap(
      fileExport.default.prototype,
      'run',
      (originalRun: neo4j.Session['run']) => {
        return function (this: RunTarget, ...args: RunArgs) {
          if (self.getConfig().ignoreOrphanedSpans) {
            if (!trace.getSpan(context.active())) {
              return originalRun.apply(this, args);
            }
          }

          const attributes: Attributes = {
            [ATTR_DB_SYSTEM_NAME]: 'neo4j',
            ...getSessionAttributes(this),
          };
          const query = getQueryText(
            args[0],
            args[1],
            self.getConfig().captureQueryText
          );
          if (query !== undefined) attributes[ATTR_DB_QUERY_TEXT] = query;
          const operation = new DatabaseOperation(
            self.tracer,
            self.duration,
            attributes
          );
          let response: neo4j.Result;
          try {
            response = originalRun.apply(this, args);
          } catch (error) {
            operation.end(getErrorAttributes(error), error);
            throw error;
          }

          const patchObserver = (observer: neo4j.ResultObserver) => {
            const records: neo4j.Record[] = [];
            return {
              ...observer,
              onKeys: function (
                this: unknown,
                ...args: Parameters<NonNullable<neo4j.ResultObserver['onKeys']>>
              ) {
                if (!observer.onKeys) return;
                if (!observer.onCompleted && !observer.onNext) {
                  operation.end();
                }
                return observer.onKeys.apply(this, args);
              },
              onNext: function (
                this: unknown,
                ...args: Parameters<NonNullable<neo4j.ResultObserver['onNext']>>
              ) {
                if (self.getConfig().responseHook) {
                  records.push(args[0]);
                }
                if (observer.onNext) return observer.onNext.apply(this, args);
              },
              onCompleted: function patchedOnCompleted(
                this: unknown,
                ...args: Parameters<
                  NonNullable<neo4j.ResultObserver['onCompleted']>
                >
              ) {
                const responseHook = self.getConfig().responseHook;
                operation.end(
                  getSummaryAttributes(args[0]),
                  undefined,
                  responseHook
                    ? () =>
                        safeExecuteInTheMiddle(
                          () =>
                            responseHook(operation.span, {
                              records,
                              summary: args[0],
                            }),
                          (e) => {
                            if (e) diag.error('responseHook error', e);
                          },
                          true
                        )
                    : undefined
                );
                if (observer.onCompleted)
                  return observer.onCompleted.apply(this, args);
              },
              onError: function (
                this: unknown,
                ...args: Parameters<
                  NonNullable<neo4j.ResultObserver['onError']>
                >
              ) {
                const err = args[0];
                operation.end(getErrorAttributes(err), err);
                if (observer.onError) return observer.onError.apply(this, args);
              },
            };
          };

          // Decorate the application observer once, after the driver has converted
          // Bolt metadata into a ResultSummary. Older drivers only expose subscribe.
          if (typeof response._decorateObserver === 'function') {
            const original = response._decorateObserver;
            response._decorateObserver = function (observer) {
              return original.call(this, patchObserver(observer));
            };
          } else {
            const original = response.subscribe;
            response.subscribe = function (observer) {
              return original.call(this, patchObserver(observer));
            };
          }
          return response;
        };
      }
    );
    return fileExport;
  }
}
