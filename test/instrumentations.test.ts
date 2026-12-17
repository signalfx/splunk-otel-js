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

import { getInstrumentations } from '../src';
import {
  bundledInstrumentations,
  configureInstrumentations,
} from '../src/instrumentations';
import { cleanEnvironment } from './utils';
import { Instrumentation } from '@opentelemetry/instrumentation';
import type { InstrumentationNodeModuleDefinition } from '@opentelemetry/instrumentation';
import {
  ROOT_CONTEXT,
  TraceFlags,
  createTraceState,
  defaultTextMapSetter,
  propagation,
  trace,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { strict as assert } from 'assert';
import { normalize } from 'node:path';
import { describe, it, beforeEach } from 'node:test';
import { TediousInstrumentation } from '@opentelemetry/instrumentation-tedious';
import { OracleInstrumentation } from '@opentelemetry/instrumentation-oracledb';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { MongoDBInstrumentation } from '../src/instrumentations/external/mongodb';
import { _setDefaultOptions } from '../src/tracing/options';

describe('instrumentations', () => {
  beforeEach(cleanEnvironment);

  it('loads instrumentations if they are installed', () => {
    const loadedInstrumentations = getInstrumentations();
    assert.equal(loadedInstrumentations.length, 43);
  });

  it('does not load instrumentations if OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED is false', () => {
    process.env.OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED = 'false';
    assert.equal(getInstrumentations().length, 0);
  });

  it('can load instrumentations one at a time via env vars', () => {
    for (const bundled of bundledInstrumentations) {
      process.env.OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED = 'false';
      process.env[
        `OTEL_INSTRUMENTATION_${bundled.shortName.toUpperCase()}_ENABLED`
      ] = 'true';
      const instrumentations = getInstrumentations();
      assert.equal(instrumentations.length, 1);
      const instrumentation: Instrumentation = instrumentations[0];
      // Dots in the instrumentation name are removed in the short name, e.g. socket.io -> socketio
      const instrumentationName = instrumentation.instrumentationName.replace(
        '.',
        ''
      );
      assert(
        instrumentationName.includes(bundled.shortName.replace('_', '-')),
        instrumentation.instrumentationName
      );
      cleanEnvironment();
    }
  });

  it('can load multiple instrumentations via env vars', () => {
    process.env.OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED = 'false';
    process.env.OTEL_INSTRUMENTATION_REDIS_ENABLED = 'true';
    process.env.OTEL_INSTRUMENTATION_PG_ENABLED = 'true';
    const instrumentations = getInstrumentations();
    assert.equal(instrumentations.length, 2);
  });

  it('can disable a specific instrumentation', () => {
    process.env.OTEL_INSTRUMENTATION_REDIS_ENABLED = 'false';
    const loadedInstrumentations = getInstrumentations();
    assert.equal(
      loadedInstrumentations.find(
        (instr) =>
          instr.instrumentationName === '@opentelemetry/instrumentation-redis'
      ),
      undefined
    );
    assert.equal(loadedInstrumentations.length, 42);
  });

  describe('database trace context propagation', () => {
    for (const [name, option, env, enabled] of [
      ['disabled by default', undefined, undefined, false],
      ['disabled explicitly', false, undefined, false],
      ['enabled by option', true, undefined, true],
      ['enabled by environment', undefined, 'true', true],
    ] as const) {
      it(`configures MongoDB at construction (${name})`, () => {
        process.env.OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED = 'false';
        process.env.OTEL_INSTRUMENTATION_MONGODB_ENABLED = 'true';
        if (env !== undefined) {
          process.env.SPLUNK_DB_TRACE_CONTEXT_PROPAGATION_ENABLED = env;
        }
        const options = _setDefaultOptions({
          databaseTraceContextPropagationEnabled: option,
        });
        const instrumentations = options.instrumentations.flat();
        try {
          assert.strictEqual(instrumentations.length, 1);
          const instrumentation = instrumentations[0];
          assert.ok(instrumentation instanceof MongoDBInstrumentation);
          assert.strictEqual(
            options.databaseTraceContextPropagationEnabled,
            enabled
          );
          assert.strictEqual(
            instrumentation.getConfig().addCommentToCommands,
            enabled
          );
          const definitions =
            instrumentation.getModuleDefinitions() as InstrumentationNodeModuleDefinition[];
          assert.strictEqual(
            definitions.some((definition) =>
              definition.files?.some(
                (file) =>
                  file.name === normalize('mongodb/lib/cmap/commands.js')
              )
            ),
            enabled
          );
        } finally {
          instrumentations.forEach((instrumentation) =>
            instrumentation.disable()
          );
        }
      });
    }

    it('defaults MongoDB comments to W3C Trace Context without baggage', () => {
      process.env.OTEL_INSTRUMENTATION_COMMON_DEFAULT_ENABLED = 'false';
      process.env.OTEL_INSTRUMENTATION_MONGODB_ENABLED = 'true';
      const [instrumentation] = getInstrumentations({
        databaseTraceContextPropagationEnabled: true,
      }) as MongoDBInstrumentation[];
      try {
        const propagator = instrumentation.getConfig().commentPropagator;
        assert.ok(propagator instanceof W3CTraceContextPropagator);
        const ctx = trace.setSpanContext(
          propagation.setBaggage(
            ROOT_CONTEXT,
            propagation.createBaggage({ job: { value: 'rollup' } })
          ),
          {
            traceId: '0123456789abcdef0123456789abcdef',
            spanId: '0123456789abcdef',
            traceFlags: TraceFlags.SAMPLED,
            traceState: createTraceState('vendor=value'),
          }
        );
        const carrier = {};
        propagator.inject(ctx, carrier, defaultTextMapSetter);
        assert.deepStrictEqual(carrier, {
          traceparent:
            '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
          tracestate: 'vendor=value',
        });
      } finally {
        instrumentation.disable();
      }
    });

    it('sets enableTraceContextPropagation on TediousInstrumentation when enabled', () => {
      const tediousInstr = new TediousInstrumentation();

      configureInstrumentations({
        tracing: {
          databaseTraceContextPropagationEnabled: true,
          instrumentations: [tediousInstr],
        },
      } as any);

      const config = tediousInstr.getConfig() as Record<string, unknown>;
      assert.strictEqual(config.enableTraceContextPropagation, true);
    });

    it('sets enableTraceContextPropagation on PgInstrumentation when enabled', () => {
      const pgInstr = new PgInstrumentation();

      configureInstrumentations({
        tracing: {
          databaseTraceContextPropagationEnabled: true,
          instrumentations: [pgInstr],
        },
      } as any);

      const config = pgInstr.getConfig() as Record<string, unknown>;
      assert.strictEqual(config.enableTraceContextPropagation, true);
    });

    it('sets propagateTraceContextToSessionAction on OracleInstrumentation when enabled', () => {
      const oracleInstr = new OracleInstrumentation();

      configureInstrumentations({
        tracing: {
          databaseTraceContextPropagationEnabled: true,
          instrumentations: [oracleInstr],
        },
      } as any);

      const config = oracleInstr.getConfig() as Record<string, unknown>;
      assert.strictEqual(config.propagateTraceContextToSessionAction, true);
    });
  });
});
