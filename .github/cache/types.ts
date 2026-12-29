interface R2Config {
  readonly accessKeyId: string;
  readonly bucket: string;
  readonly endpoint: string;
  readonly secretAccessKey: string;
}

interface R2ObjectInfo {
  readonly eTag: string;
  readonly key: string;
  readonly lastModifiedMs: number;
  readonly size: number;
}

interface ObjectStore {
  readonly delete: (key: string) => Promise<void>;
  readonly list: (prefix?: string) => Promise<readonly R2ObjectInfo[]>;
  readonly readText: (key: string) => Promise<string | null>;
  readonly size: (key: string) => Promise<number | null>;
  readonly writeFile: (key: string, filePath: string) => Promise<void>;
  readonly writeText: (key: string, text: string, contentType?: string) => Promise<void>;
}

type PackageOutputs = Readonly<Record<string, readonly string[]>>;

interface ParsedNarinfo {
  readonly fileSize: number;
  readonly references: readonly string[];
  readonly storePath: string;
  readonly url: string;
}

interface PinRecord {
  readonly closureVerified: boolean;
  readonly gitRev: string;
  readonly package: string;
  readonly repo: string;
  readonly rootHashes: readonly string[];
  readonly rootStorePaths: readonly string[];
  readonly schemaVersion: number;
  readonly system: string;
  readonly updatedAt: string;
}

interface NarinfoIndexEntry {
  readonly eTag: string;
  readonly fileSize: number;
  readonly references: readonly string[];
  readonly url: string;
}

interface GcPlanInput {
  readonly graceMs: number;
  readonly narObjects: readonly R2ObjectInfo[];
  readonly narinfoIndex: Readonly<Record<string, NarinfoIndexEntry>>;
  readonly narinfoObjects: readonly R2ObjectInfo[];
  readonly nowMs: number;
  readonly pins: readonly PinRecord[];
  readonly previousTombstones: Readonly<Record<string, string>>;
  readonly retentionMs: number;
}

interface GcPlan {
  readonly deadNarinfoKeys: readonly string[];
  readonly liveNarCount: number;
  readonly liveNarinfoCount: number;
  readonly narsToDelete: readonly string[];
  readonly nextTombstones: Readonly<Record<string, string>>;
  readonly tombstonedNarCount: number;
}

export type {
  GcPlan,
  GcPlanInput,
  NarinfoIndexEntry,
  ObjectStore,
  PackageOutputs,
  ParsedNarinfo,
  PinRecord,
  R2Config,
  R2ObjectInfo
};
