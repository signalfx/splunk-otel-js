import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DiagLogger } from '@opentelemetry/api';
import { createScanFileOperations } from './scanFileOperations';
import { findPackageJsonFiles } from './utils';
import { STATIC_SBOM_METADATA } from './utils/metadata';

interface PackageJsonLike {
  name: string;
  version: string;
  license?: string | null;
}

const parsePackageJsons = async (
  diag: DiagLogger,
  files = createScanFileOperations()
): Promise<Map<string, string>> => {
  const uniqueLoadedPaths = new Map<string, 'true'>();
  const uniquePathsToSearch = new Set<string>();
  const uniqueNotLoadedPaths = new Map<string, 'false'>();
  const finalList = new Map<string, string>();
  const visited = new Set<string>();

  for (const moduleDirectory of files.moduleDirectories) {
    let directory = moduleDirectory;
    while (!visited.has(directory)) {
      visited.add(directory);

      if (directory.includes('node_modules')) {
        uniquePathsToSearch.add(directory.replace(/(.*?node_modules).*/, '$1'));
      }

      const packageJsonPath = path.join(directory, 'package.json');
      try {
        await files.run(() => fs.access(packageJsonPath));
        uniqueLoadedPaths.set(packageJsonPath, 'true');
        break;
      } catch {
        files.signal?.throwIfAborted();
        directory = path.dirname(directory);
      }
    }
  }

  for (const modulesPath of uniquePathsToSearch) {
    const found = await findPackageJsonFiles(modulesPath, diag, files);
    for (const packageJsonPath of found) {
      uniqueNotLoadedPaths.set(packageJsonPath, 'false');
    }
  }

  const masterList = new Map<string, 'true' | 'false'>([
    ...uniqueNotLoadedPaths,
    ...uniqueLoadedPaths,
  ]);

  for (const [filePath, loadedFlag] of masterList) {
    try {
      const pkg = await files.run(() => require(filePath) as PackageJsonLike);
      const realDir = path.dirname(
        await files.run(() => fs.realpath(filePath))
      );

      finalList.set(
        pkg.name + pkg.version + path.dirname(filePath),
        JSON.stringify(
          new STATIC_SBOM_METADATA(
            pkg.name,
            pkg.version,
            realDir,
            null,
            loadedFlag === 'true',
            null,
            pkg.license ?? null
          )
        )
      );
    } catch {
      files.signal?.throwIfAborted();
      // Ignore unreadable or malformed package manifests.
    }
  }

  return finalList;
};

export { parsePackageJsons };
