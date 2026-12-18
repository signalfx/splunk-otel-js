import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);

export async function gzipAndBase64Encode(logBody: string): Promise<string> {
  const compressed = await gzipAsync(logBody);

  return compressed.toString('base64');
}
