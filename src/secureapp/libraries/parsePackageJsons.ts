import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DiagLogger } from '@opentelemetry/api';
import { findPackageJsonFiles } from './utils';
import { STATIC_SBOM_METADATA } from './utils/metadata';

interface PackageJsonLike {
  name: string;
  version: string;
  license?: string | null;
}

const parsePackageJsons = async (
  diag: DiagLogger
): Promise<Map<string, string>> => {
  const uniqueLoadedPaths = new Map<string, 'true'>();
  const uniquePathsToSearch = new Map<string, 'N/A'>();
  const uniqueNotLoadedPaths = new Map<string, 'false'>();
  const finalList = new Map<string, string>();

  await Promise.all(
    Object.values(require.cache).map(async (cachedModule) => {
      if (!cachedModule?.filename) {
        return;
      }

      let filePath = cachedModule.filename;
      while (filePath !== path.dirname(filePath)) {
        filePath = path.dirname(filePath);

        if (filePath.includes('node_modules')) {
          uniquePathsToSearch.set(
            filePath.replace(/(.*?node_modules).*/, '$1'),
            'N/A'
          );
        }

        const packageJsonPath = path.join(filePath, 'package.json');
        try {
          await fs.access(packageJsonPath);
          uniqueLoadedPaths.set(packageJsonPath, 'true');
          break;
        } catch {
          // not found at this level, continue walking up
        }
      }
    })
  );

  await Promise.all(
    Array.from(uniquePathsToSearch.keys()).map(async (modulesPath) => {
      const found = await findPackageJsonFiles(modulesPath, diag);
      for (const packageJsonPath of found) {
        uniqueNotLoadedPaths.set(packageJsonPath, 'false');
      }
    })
  );

  const masterList = new Map<string, 'true' | 'false'>([
    ...uniqueNotLoadedPaths,
    ...uniqueLoadedPaths,
  ]);

  await Promise.all(
    Array.from(masterList).map(async ([filePath, loadedFlag]) => {
      const loaded = loadedFlag === 'true';

      try {
        const pkg = require(filePath) as PackageJsonLike;
        const realDir = path.dirname(await fs.realpath(filePath));

        finalList.set(
          pkg.name + pkg.version + path.dirname(filePath),
          JSON.stringify(
            new STATIC_SBOM_METADATA(
              pkg.name,
              pkg.version,
              realDir,
              null,
              loaded,
              null,
              pkg.license ?? null
            )
          )
        );
      } catch {
        // Ignore unreadable or malformed package manifests.
      }
    })
  );

  return finalList;
};

export { parsePackageJsons };
