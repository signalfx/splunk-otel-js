import * as fs from 'node:fs/promises';
import * as path from 'node:path';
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

const parseLockFiles = async (): Promise<Map<string, string>> => {
  const lockFilesSet = new Set<string>();
  const finalList = new Map<string, string>();

  await Promise.all(
    Object.values(require.cache).map(async (cachedModule) => {
      if (!cachedModule?.filename) {
        return;
      }

      let filePath = cachedModule.filename;
      while (filePath !== path.dirname(filePath)) {
        filePath = path.dirname(filePath);

        const packageLock = path.join(filePath, 'package-lock.json');
        const yarnLock = path.join(filePath, 'yarn.lock');

        await Promise.all([
          fs.access(packageLock).then(
            () => lockFilesSet.add(packageLock),
            () => undefined
          ),
          fs.access(yarnLock).then(
            () => lockFilesSet.add(yarnLock),
            () => undefined
          ),
        ]);
      }
    })
  );

  await Promise.all(
    Array.from(lockFilesSet).map(async (lockFile) => {
      let packages: Record<string, PackageEntry> = {};
      let replacement: string | RegExp;
      let fileType: 'package' | 'yarn';

      let devDependenciesSet = new Set<string>();

      if (lockFile.includes('package-lock')) {
        const packageLockFile = await fs.readFile(lockFile, 'utf8');
        packages =
          (
            JSON.parse(packageLockFile) as {
              packages?: Record<string, PackageEntry>;
            }
          ).packages ?? {};
        replacement = 'node_modules/';
        fileType = 'package';
      } else {
        const yarnLockFile = await fs.readFile(lockFile, 'utf8');
        packages = lockfile.parse(yarnLockFile).object ?? {};
        replacement = /(?<!^)@.*/;
        fileType = 'yarn';

        const packageJsonPath = lockFile.replace('yarn.lock', 'package.json');
        try {
          await fs.access(packageJsonPath);
          devDependenciesSet = getDevDependencies(
            packages,
            require(packageJsonPath) as PackageJsonWithDevDependencies
          );
        } catch {
          // no package.json alongside yarn.lock
        }
      }

      const realLockDir = path.dirname(await fs.realpath(lockFile));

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
    })
  );

  return finalList;
};

export { parseLockFiles };
