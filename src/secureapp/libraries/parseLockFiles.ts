import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createScanFileOperations } from './scanFileOperations';
import { getDevDependencies, getPkgScope } from './utils';
import { STATIC_SBOM_METADATA } from './utils/metadata';

interface PackageEntry {
  version: string;
  integrity?: string;
  dev?: boolean;
  dependencies?: Record<string, string>;
}

interface PackageJsonWithDevDependencies {
  devDependencies?: Record<string, string>;
}

const lockfile = require('@yarnpkg/lockfile') as {
  parse: (content: string) => { object?: Record<string, PackageEntry> };
};

const parseLockFiles = async (
  files = createScanFileOperations()
): Promise<Map<string, string>> => {
  const lockFilesSet = new Set<string>();
  const finalList = new Map<string, string>();
  const visited = new Set<string>();

  for (const moduleDirectory of files.moduleDirectories) {
    let directory = moduleDirectory;
    while (!visited.has(directory)) {
      visited.add(directory);
      for (const name of ['package-lock.json', 'yarn.lock']) {
        const lockFile = path.join(directory, name);
        try {
          await files.run(() => fs.access(lockFile));
          lockFilesSet.add(lockFile);
        } catch {
          files.signal?.throwIfAborted();
        }
      }
      directory = path.dirname(directory);
    }
  }

  for (const lockFile of lockFilesSet) {
    let packages: Record<string, PackageEntry> = {};
    let replacement: string | RegExp;
    let fileType: 'package' | 'yarn';

    let devDependenciesSet = new Set<string>();

    if (lockFile.includes('package-lock')) {
      const packageLockFile = await files.run(() =>
        fs.readFile(lockFile, 'utf8')
      );
      packages =
        (
          JSON.parse(packageLockFile) as {
            packages?: Record<string, PackageEntry>;
          }
        ).packages ?? {};
      replacement = 'node_modules/';
      fileType = 'package';
    } else {
      const yarnLockFile = await files.run(() => fs.readFile(lockFile, 'utf8'));
      packages = lockfile.parse(yarnLockFile).object ?? {};
      replacement = /(?<!^)@.*/;
      fileType = 'yarn';

      const packageJsonPath = lockFile.replace('yarn.lock', 'package.json');
      try {
        await files.run(() => fs.access(packageJsonPath));
        devDependenciesSet = getDevDependencies(
          packages,
          await files.run(
            () => require(packageJsonPath) as PackageJsonWithDevDependencies
          )
        );
      } catch {
        files.signal?.throwIfAborted();
        // no package.json alongside yarn.lock
      }
    }

    const realLockDir = path.dirname(
      await files.run(() => fs.realpath(lockFile))
    );

    for (const property in packages) {
      if (property === '') {
        continue;
      }

      const packageEntry = packages[property];
      const packageName = property.replace(replacement, '');
      const moduleLocation = path.join(
        realLockDir,
        'node_modules',
        packageName
      );
      const identifier = packageName + packageEntry.version + moduleLocation;

      finalList.set(
        identifier,
        JSON.stringify(
          new STATIC_SBOM_METADATA(
            packageName,
            packageEntry.version,
            moduleLocation,
            getPkgScope(fileType, property, packages, devDependenciesSet),
            null,
            packageEntry.integrity ?? null,
            null
          )
        )
      );
    }
  }

  return finalList;
};

export { parseLockFiles };
