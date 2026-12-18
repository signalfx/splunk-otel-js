interface SbomMetadata {
  name: string;
  version: string;
  location: string;
  scope: string | null;
  loaded: boolean | null;
  checksum: string | null;
  license: string | null;
  [key: string]: unknown;
}

class STATIC_SBOM_METADATA implements SbomMetadata {
  [key: string]: unknown;
  name: string;
  version: string;
  location: string;
  scope: string | null;
  loaded: boolean | null;
  checksum: string | null;
  license: string | null;

  constructor(
    name: string,
    version: string,
    location: string,
    scope: string | null,
    loaded: boolean | null,
    checksum: string | null,
    license: string | null
  ) {
    this.name = name;
    this.version = version;
    this.location = location;
    this.scope = scope;
    this.loaded = loaded;
    this.checksum = checksum;
    this.license = license;
  }
}

export { STATIC_SBOM_METADATA };
export type { SbomMetadata };
