import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

for (const version of [manifest.version, `${manifest.version}-snapshot.123`]) {
  test(`npm pack includes the runtime SPDX graph for ${version}`, (t) => {
    const work = mkdtempSync(join(tmpdir(), 'splunk-sbom-test-'));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    mkdirSync(join(work, 'scripts'));
    cpSync(
      join(root, 'scripts/generate-sbom.mjs'),
      join(work, 'scripts/generate-sbom.mjs')
    );
    cpSync(join(root, '.gitignore'), join(work, '.gitignore'));
    writeFileSync(
      join(work, 'package.json'),
      JSON.stringify({ ...manifest, version })
    );
    const lock = JSON.parse(
      readFileSync(join(root, 'package-lock.json'), 'utf8')
    );
    writeFileSync(join(work, 'package-lock.json'), JSON.stringify(lock));
    const args = ['pack', '--offline', '--ignore-scripts=false'];
    const npm = process.env.npm_execpath;
    execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
      cwd: work,
      stdio: 'pipe',
      env: { ...process.env, NODE_ENV: 'production' },
    });
    const packed = JSON.parse(
      execFileSync(
        'tar',
        [
          '-xOf',
          join(work, `splunk-otel-${version}.tgz`),
          'package/splunk-otel.spdx.json',
        ],
        {
          encoding: 'utf8',
        }
      )
    );
    assert.equal(packed.spdxVersion, 'SPDX-2.3');
    assert.equal(packed.name, `${manifest.name}@${version}`);
    const names = new Set(packed.packages.map((entry) => entry.name));
    for (const name of Object.keys(manifest.dependencies))
      assert.ok(names.has(name), name);
    for (const name of [
      '@splunk/jsonschema-to-typescript',
      '@splunk/otel-esbuild-plugin-node',
      'esbuild',
      'oxfmt',
      'oxlint',
    ]) {
      assert.ok(
        !names.has(name),
        `${name} must not appear in the agent's runtime SBOM`
      );
    }
    const ids = new Set([
      packed.SPDXID,
      ...packed.packages.map((entry) => entry.SPDXID),
    ]);
    for (const entry of packed.relationships) {
      assert.ok(ids.has(entry.spdxElementId));
      assert.ok(ids.has(entry.relatedSpdxElement));
    }
    assert.deepEqual(
      JSON.parse(readFileSync(join(work, 'package-lock.json'), 'utf8')),
      lock
    );
    assert.ok(
      !existsSync(join(work, 'node_modules')),
      'Generation must not install dependencies'
    );
  });
}
