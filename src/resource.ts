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
  detectResources,
  hostDetector,
  osDetector,
  processDetector,
  Resource,
  ResourceDetector,
  resourceAttributesEnvDetector,
  serviceInstanceIdDetector,
  serviceNameEnvDetector,
} from '@opentelemetry/resources';
import { attributeFilter } from './configuration/convert';
import { containerDetector } from '@opentelemetry/resource-detector-container';
import { distroDetector } from './detectors/DistroDetector';
import { telemetrySdkDetector } from './detectors/TelemetrySdkDetector';
import { getConfigResourceDetection } from './configuration';
import type { ExperimentalResourceDetectorConfigModel as ExperimentalResourceDetector } from '@opentelemetry/sdk-config';

const defaultDetectors = [
  distroDetector,
  containerDetector,
  serviceInstanceIdDetector,
  resourceAttributesEnvDetector,
  serviceNameEnvDetector,
  hostDetector,
  osDetector,
  processDetector,
  telemetrySdkDetector,
];

let detectedResource: Resource | undefined;

function toDetectors(rd: ExperimentalResourceDetector): ResourceDetector[] {
  if (rd.container !== undefined) return [containerDetector];
  if (rd.host !== undefined) return [hostDetector, osDetector];
  if (rd.process !== undefined) return [processDetector];
  if (rd.service !== undefined)
    return [serviceInstanceIdDetector, serviceNameEnvDetector];
  throw new Error(
    `Unsupported configured resource detector: ${Object.keys(rd)[0]}`
  );
}

export function getDetectedResource() {
  if (detectedResource !== undefined) {
    return detectedResource;
  }

  const detection = getConfigResourceDetection();

  if (detection === undefined) {
    detectedResource = detectResources({
      detectors: defaultDetectors,
    });
  } else {
    const detectors = (detection.detectors ?? []).flatMap(toDetectors);
    const include =
      detection.attributes && attributeFilter(detection.attributes);
    const selected = include
      ? detectors.map((detector): ResourceDetector => ({
          detect(config) {
            const { attributes } = detector.detect(config);
            return {
              attributes: Object.fromEntries(
                Object.entries(attributes ?? {}).filter(([key]) => include(key))
              ),
            };
          },
        }))
      : detectors;
    detectedResource = detectResources({
      detectors: [distroDetector, telemetrySdkDetector, ...selected],
    });
  }

  return detectedResource;
}

export function setResource(resource: Resource) {
  detectedResource = resource;
}

export function clearResource() {
  detectedResource = undefined;
}
