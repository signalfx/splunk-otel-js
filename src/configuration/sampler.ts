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
  createAlwaysRecordSampler,
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type Sampler,
} from '@opentelemetry/sdk-trace';
import {
  isSpanContextValid,
  SpanKind,
  trace,
  type AttributeValue,
} from '@opentelemetry/api';
import {
  createComposableAlwaysOffSampler,
  createComposableAlwaysOnSampler,
  createComposableParentThresholdSampler,
  createComposableProbabilitySampler,
  createComposableRuleBasedSampler,
  createCompositeSampler,
  type ComposableSampler,
} from '@opentelemetry/sampler-composite';
import type {
  ExperimentalComposableRuleBasedSamplerRuleConfigModel as ExperimentalComposableRuleBasedSamplerRule,
  ExperimentalComposableSamplerConfigModel as ExperimentalComposableSampler,
  SamplerConfigModel as ConfigSampler,
} from '@opentelemetry/sdk-config';
import { attributeFilter } from './convert';

function matchesValue(
  value: AttributeValue | undefined,
  matches: (text: string) => boolean
) {
  if (value == null) return false;
  return (Array.isArray(value) ? value : [value]).some(
    (item) => item != null && matches(String(item))
  );
}

function samplingRule(
  rule: ExperimentalComposableRuleBasedSamplerRule
): Parameters<typeof createComposableRuleBasedSampler>[0][number] {
  const values = rule.attribute_values;
  const patterns = rule.attribute_patterns;
  const matchesPattern = patterns && attributeFilter(patterns);
  const kinds = rule.span_kinds?.map(
    (kind) => kind && SpanKind[kind.toUpperCase() as keyof typeof SpanKind]
  );
  return [
    (context, _name, kind, attributes) => {
      if (kinds && !kinds.includes(kind)) return false;
      if (rule.parent) {
        const parent = trace.getSpanContext(context);
        const parentType =
          !parent || !isSpanContextValid(parent)
            ? 'none'
            : parent.isRemote
              ? 'remote'
              : 'local';
        if (!rule.parent.includes(parentType)) return false;
      }
      if (
        values &&
        !matchesValue(attributes[values.key], (text) =>
          values.values.includes(text)
        )
      )
        return false;
      return (
        !patterns ||
        !matchesPattern ||
        matchesValue(attributes[patterns.key], matchesPattern)
      );
    },
    composableSampler(rule.sampler),
  ];
}

function composableSampler(
  config: ExperimentalComposableSampler
): ComposableSampler {
  if (config.always_on !== undefined) return createComposableAlwaysOnSampler();
  if (config.always_off !== undefined)
    return createComposableAlwaysOffSampler();
  if (config.probability !== undefined)
    return createComposableProbabilitySampler(config.probability?.ratio ?? 1);
  if (config.parent_threshold)
    return createComposableParentThresholdSampler(
      composableSampler(config.parent_threshold.root)
    );
  if (config.rule_based !== undefined)
    return createComposableRuleBasedSampler(
      (config.rule_based?.rules ?? []).map(samplingRule)
    );
  throw new Error(
    `Unsupported configured composite sampler: ${Object.keys(config)[0]}`
  );
}

export function makeSampler(sampler: ConfigSampler): Sampler {
  if (sampler.always_on !== undefined) return new AlwaysOnSampler();
  if (sampler.always_off !== undefined) return new AlwaysOffSampler();
  if (sampler.always_record !== undefined)
    return createAlwaysRecordSampler(makeSampler(sampler.always_record.root));
  if (sampler.trace_id_ratio_based !== undefined) {
    return new TraceIdRatioBasedSampler(
      sampler.trace_id_ratio_based?.ratio ?? 1
    );
  }
  if (sampler['probability/development'] !== undefined) {
    return createCompositeSampler(
      createComposableProbabilitySampler(
        sampler['probability/development']?.ratio ?? 1
      )
    );
  }
  if (sampler['composite/development'])
    return createCompositeSampler(
      composableSampler(sampler['composite/development'])
    );
  if (sampler.parent_based !== undefined) {
    const parent = sampler.parent_based;
    return new ParentBasedSampler({
      root: parent?.root ? makeSampler(parent.root) : new AlwaysOnSampler(),
      remoteParentSampled:
        parent?.remote_parent_sampled &&
        makeSampler(parent.remote_parent_sampled),
      remoteParentNotSampled:
        parent?.remote_parent_not_sampled &&
        makeSampler(parent.remote_parent_not_sampled),
      localParentSampled:
        parent?.local_parent_sampled &&
        makeSampler(parent.local_parent_sampled),
      localParentNotSampled:
        parent?.local_parent_not_sampled &&
        makeSampler(parent.local_parent_not_sampled),
    });
  }
  throw new Error(`Unsupported configured sampler: ${Object.keys(sampler)[0]}`);
}
