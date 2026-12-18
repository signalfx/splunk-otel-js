import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';

type SetResolver = (
  mapA: Map<string, string>,
  mapB: Map<string, string>
) => Map<string, string>;

describe('Libraries Utils', () => {
  test('should load setResolver function', () => {
    const { setResolver } = require('../../src/secureapp/libraries/utils') as {
      setResolver: SetResolver;
    };
    assert.equal(typeof setResolver, 'function');
  });

  test('should setResolver handle empty maps', () => {
    const { setResolver } = require('../../src/secureapp/libraries/utils') as {
      setResolver: SetResolver;
    };

    const packageMap = new Map<string, string>();
    const lockMap = new Map<string, string>();

    const result = setResolver(packageMap, lockMap);

    assert.equal(result instanceof Map, true);
    assert.equal(result.size, 0);
  });

  test('should setResolver merge package and lock data', () => {
    const { setResolver } = require('../../src/secureapp/libraries/utils') as {
      setResolver: SetResolver;
    };

    const packageMap = new Map<string, string>([
      [
        'test-package',
        JSON.stringify({
          name: 'test-package',
          version: '1.0.0',
          loaded: true,
          location: '/path/to/package',
        }),
      ],
    ]);

    const lockMap = new Map<string, string>([
      [
        'test-package',
        JSON.stringify({
          name: 'test-package',
          version: '1.0.0',
          resolved: 'https://registry.com/test-package',
          integrity: 'sha1-test',
        }),
      ],
    ]);

    const result = setResolver(packageMap, lockMap);

    assert.equal(result instanceof Map, true);
    assert.equal(result.has('test-package'), true);

    const mergedRaw = result.get('test-package');
    if (mergedRaw === undefined) {
      throw new Error('Expected merged package to exist');
    }

    const mergedData = JSON.parse(mergedRaw) as Record<string, unknown>;
    assert.equal(mergedData.name, 'test-package');
    assert.equal(mergedData.version, '1.0.0');
    assert.equal(mergedData.loaded, true);
    assert.equal(mergedData.location, '/path/to/package');
    assert.equal(mergedData.resolved, undefined);
    assert.equal(mergedData.integrity, undefined);
  });

  test('should setResolver handle packages only in package map', () => {
    const { setResolver } = require('../../src/secureapp/libraries/utils') as {
      setResolver: SetResolver;
    };

    const packageMap = new Map<string, string>([
      [
        'unique-package',
        JSON.stringify({
          name: 'unique-package',
          version: '1.0.0',
          loaded: true,
          location: '/path/to/unique',
        }),
      ],
    ]);

    const lockMap = new Map<string, string>();

    const result = setResolver(packageMap, lockMap);

    assert.equal(result instanceof Map, true);
    assert.equal(result.has('unique-package'), true);

    const packageRaw = result.get('unique-package');
    if (packageRaw === undefined) {
      throw new Error('Expected package-map package to exist');
    }

    const packageData = JSON.parse(packageRaw) as Record<string, unknown>;
    assert.equal(packageData.name, 'unique-package');
    assert.equal(packageData.loaded, true);
  });

  test('should setResolver handle packages only in lock map', () => {
    const { setResolver } = require('../../src/secureapp/libraries/utils') as {
      setResolver: SetResolver;
    };

    const packageMap = new Map<string, string>();

    const lockMap = new Map<string, string>([
      [
        'lock-only-package',
        JSON.stringify({
          name: 'lock-only-package',
          version: '1.0.0',
          resolved: 'https://registry.com/lock-only',
          integrity: 'sha1-lockonly',
        }),
      ],
    ]);

    const result = setResolver(packageMap, lockMap);

    assert.equal(result instanceof Map, true);
    assert.equal(result.has('lock-only-package'), true);

    const packageRaw = result.get('lock-only-package');
    if (packageRaw === undefined) {
      throw new Error('Expected lock-map package to exist');
    }

    const packageData = JSON.parse(packageRaw) as Record<string, unknown>;
    assert.equal(packageData.name, 'lock-only-package');
    assert.equal(packageData.resolved, 'https://registry.com/lock-only');
  });
});
