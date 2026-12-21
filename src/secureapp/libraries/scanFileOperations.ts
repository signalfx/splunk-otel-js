import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const FILE_OPERATIONS_PER_BATCH = 8;
const FILE_BATCH_PAUSE_MS = 25;

export function createScanFileOperations(signal?: AbortSignal) {
  const moduleDirectories = new Set<string>();
  for (const cachedModule of Object.values(require.cache)) {
    if (cachedModule?.filename) {
      moduleDirectories.add(dirname(cachedModule.filename));
    }
  }

  let remaining = FILE_OPERATIONS_PER_BATCH;
  return {
    moduleDirectories,
    signal,
    // Scan callers await each operation before submitting the next one.
    async run<T>(operation: () => T | Promise<T>): Promise<T> {
      if (remaining === 0) {
        await sleep(FILE_BATCH_PAUSE_MS, undefined, { signal, ref: !signal });
        remaining = FILE_OPERATIONS_PER_BATCH;
      }
      signal?.throwIfAborted();
      remaining--;
      const result = await operation();
      signal?.throwIfAborted();
      return result;
    },
  };
}

export type ScanFileOperations = ReturnType<typeof createScanFileOperations>;
