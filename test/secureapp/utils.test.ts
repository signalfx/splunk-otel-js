import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as zlib from 'node:zlib';
import { gzipAndBase64Encode } from '../../src/secureapp/utils';

describe('Utils', () => {
  describe('gzipAndBase64Encode', () => {
    test('should compress and base64 encode a string', async () => {
      const testString = 'Hello, World!';
      const result = await gzipAndBase64Encode(testString);

      assert.equal(typeof result, 'string');
      assert.match(result, /^[A-Za-z0-9+/]+=*$/);

      const decoded = Buffer.from(result, 'base64');
      const decompressed = zlib.gunzipSync(decoded).toString('utf-8');
      assert.equal(decompressed, testString);
    });

    test('should handle empty string', async () => {
      const result = await gzipAndBase64Encode('');
      assert.equal(typeof result, 'string');
      assert.equal(result.length > 0, true);
    });

    test('should handle JSON strings', async () => {
      const jsonString = JSON.stringify({ key: 'value', number: 42 });
      const result = await gzipAndBase64Encode(jsonString);

      assert.equal(typeof result, 'string');

      const decoded = Buffer.from(result, 'base64');
      const decompressed = zlib.gunzipSync(decoded).toString('utf-8');
      assert.deepEqual(JSON.parse(decompressed), { key: 'value', number: 42 });
    });
  });
});
