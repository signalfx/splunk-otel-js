import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'splunk-otel-sbom-'));
let sbom;
try {
  // Isolate the published agent from sibling workspaces and their peer links.
  const manifest = { ...pkg };
  delete manifest.workspaces;
  lock.version = pkg.version;
  lock.packages[''] = manifest;
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (entry.link) {
      delete lock.packages[entry.resolved];
      delete lock.packages[path];
    }
  }
  writeFileSync(join(work, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(work, 'package-lock.json'), JSON.stringify(lock));
  const args = [
    'sbom',
    '--sbom-format=spdx',
    '--include=dev',
    '--include=peer',
    '--include=optional',
    '--package-lock-only',
    '--offline',
  ];
  const npm = process.env.npm_execpath;
  sbom = JSON.parse(
    execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
      cwd: work,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    })
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}

const root = sbom.packages.find(
  (entry) => entry.name === pkg.name && entry.versionInfo === pkg.version
);
assert.ok(root, 'SBOM must describe the package being published');
const packages = new Map(sbom.packages.map((entry) => [entry.SPDXID, entry]));
const directDependencies = new Set(
  Object.keys({
    ...pkg.dependencies,
    ...pkg.optionalDependencies,
    ...pkg.peerDependencies,
  })
);
const dependencyTypes = new Set([
  'DEPENDENCY_OF',
  'OPTIONAL_DEPENDENCY_OF',
  'PREREQUISITE_FOR',
]);
// npm also reports orphaned lockfile entries. Keep only the agent's runtime graph.
const dependencies = sbom.relationships.filter(
  (entry) =>
    dependencyTypes.has(entry.relationshipType) &&
    (entry.relatedSpdxElement !== root.SPDXID ||
      directDependencies.has(packages.get(entry.spdxElementId)?.name))
);
const included = new Set([root.SPDXID]);
for (const id of included) {
  for (const entry of dependencies) {
    if (entry.relatedSpdxElement === id) included.add(entry.spdxElementId);
  }
}
sbom.packages = sbom.packages.filter((entry) => included.has(entry.SPDXID));
included.add(sbom.SPDXID);
sbom.relationships = sbom.relationships.filter(
  (entry) =>
    included.has(entry.spdxElementId) &&
    included.has(entry.relatedSpdxElement) &&
    (entry.relationshipType === 'DESCRIBES' || dependencies.includes(entry))
);
writeFileSync('splunk-otel.spdx.json', JSON.stringify(sbom, null, 2) + '\n');
