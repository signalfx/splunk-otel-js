import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import type { DiagLogger } from '@opentelemetry/api';
import type { SbomMetadata } from './metadata';

interface PackageEntry {
  dev?: boolean;
  dependencies?: Record<string, string>;
}

interface PackageJsonWithDevDependencies {
  devDependencies?: Record<string, string>;
}

const getDevDependencies = (
  yarnLock: Record<string, PackageEntry>,
  packageJson: PackageJsonWithDevDependencies
): Set<string> => {
  const devDependencies = Object.keys(packageJson.devDependencies ?? {});
  const identifiedDevDependencies = new Set<string>();

  const extractDependencies = (entry: PackageEntry): string[] => {
    if (!entry.dependencies) {
      return [];
    }

    return Object.keys(entry.dependencies).map(
      (dependencyName) =>
        `${dependencyName}@${entry.dependencies?.[dependencyName]}`
    );
  };

  const markDevDependency = (dependencyKey: string): void => {
    if (
      !identifiedDevDependencies.has(dependencyKey) &&
      yarnLock[dependencyKey]
    ) {
      identifiedDevDependencies.add(dependencyKey);
      extractDependencies(yarnLock[dependencyKey]).forEach(markDevDependency);
    }
  };

  devDependencies.forEach((dependencyName) => {
    const version = packageJson.devDependencies?.[dependencyName];
    if (version) {
      markDevDependency(`${dependencyName}@${version}`);
    }
  });

  return identifiedDevDependencies;
};

const getPkgScope = (
  fileType: 'package' | 'yarn',
  property: string,
  packages: Record<string, PackageEntry>,
  devDependenciesSet: Set<string>
): 'production' | 'development' => {
  if (fileType === 'package') {
    return packages[property]?.dev ? 'development' : 'production';
  }

  return devDependenciesSet.has(property) ? 'development' : 'production';
};

const findPackageJsonFiles = async (
  startPath: string,
  diag: DiagLogger,
  result: string[] = []
): Promise<string[]> => {
  let stat: Stats;
  try {
    stat = await fs.lstat(startPath);
  } catch {
    diag.warn('Invalid directory path provided');
    return result;
  }

  if (!stat.isDirectory()) {
    diag.warn('Invalid directory path provided');
    return result;
  }

  const files = await fs.readdir(startPath);
  await Promise.all(
    files.map(async (fileName) => {
      const filePath = path.join(startPath, fileName);
      const fileStat = await fs.lstat(filePath);
      if (fileStat.isDirectory()) {
        await findPackageJsonFiles(filePath, diag, result);
      } else if (fileName === 'package.json') {
        result.push(filePath);
      }
    })
  );

  return result;
};

const setResolver = (
  mapA: Map<string, string>,
  mapB: Map<string, string>
): Map<string, string> => {
  const mergedMap = new Map<string, string>();

  const processMap = (map: Map<string, string>): void => {
    map.forEach((value, key) => {
      const parsedValue = JSON.parse(value) as SbomMetadata;

      if (mergedMap.has(key)) {
        const existingObject = JSON.parse(
          mergedMap.get(key) as string
        ) as SbomMetadata;

        const mergedObject: SbomMetadata = {
          ...existingObject,
          scope: existingObject.scope ?? parsedValue.scope,
          loaded: existingObject.loaded ?? parsedValue.loaded,
          checksum: existingObject.checksum ?? parsedValue.checksum,
          license: existingObject.license ?? parsedValue.license,
        };

        mergedMap.set(key, JSON.stringify(mergedObject));
      } else {
        mergedMap.set(key, value);
      }
    });
  };

  processMap(mapA);
  processMap(mapB);

  return mergedMap;
};

export { findPackageJsonFiles, getDevDependencies, getPkgScope, setResolver };
