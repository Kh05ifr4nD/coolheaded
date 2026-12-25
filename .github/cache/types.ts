type EnvMap = Readonly<Record<string, string | undefined>>;

type JsonValue =
  boolean | null | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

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

interface RetryOptions {
  readonly baseDelayMs?: number;
  readonly maxAttempts?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
  readonly sleep?: (delayMs: number) => Promise<void>;
}

type SettledOutcome<Value> =
  { readonly ok: true; readonly value: Value } | { readonly error: unknown; readonly ok: false };

interface ObjectStore {
  readonly delete: (key: string) => Promise<void>;
  readonly exists: (key: string) => Promise<boolean>;
  readonly getText: (key: string) => Promise<string | null>;
  readonly list: (prefix?: string) => Promise<readonly R2ObjectInfo[]>;
  readonly putText: (key: string, content: string, contentType: string) => Promise<void>;
}

interface ParsedNarinfo {
  readonly references: readonly string[];
  readonly storePath: string;
  readonly url: string;
}

interface PinRecord {
  readonly gitRev: string;
  readonly package: string;
  readonly repo: string;
  readonly rootHashes: readonly string[];
  readonly rootStorePaths: readonly string[];
  readonly schemaVersion: 1;
  readonly system: string;
  readonly updatedAt: string;
}

interface CreatePinInput {
  readonly gitRev: string;
  readonly package: string;
  readonly repo: string;
  readonly rootStorePaths: readonly string[];
  readonly system: string;
  readonly updatedAt: string;
}

interface NarinfoIndexEntry {
  readonly eTag: string;
  readonly references: readonly string[];
  readonly url: string;
}

type NarinfoIndex = Readonly<Record<string, NarinfoIndexEntry>>;

type NarinfoIndexParseResult =
  | { readonly index: NarinfoIndex; readonly ok: true }
  | { readonly ok: false; readonly reason: string };

type TombstoneMap = Readonly<Record<string, string>>;

interface GcPlanInput {
  readonly allowEmptyPins: boolean;
  readonly graceMs: number;
  readonly narObjects: readonly R2ObjectInfo[];
  readonly narinfoIndex: NarinfoIndex;
  readonly narinfoObjects: readonly R2ObjectInfo[];
  readonly nowMs: number;
  readonly pins: readonly PinRecord[];
  readonly previousTombstones: TombstoneMap;
  readonly retentionMs: number;
}

interface GcPlan {
  readonly deadNarinfoKeys: readonly string[];
  readonly liveNarCount: number;
  readonly liveNarinfoCount: number;
  readonly narsToDelete: readonly string[];
  readonly nextTombstones: TombstoneMap;
  readonly tombstonedNarCount: number;
}

interface GcOptions {
  readonly allowEmptyPins: boolean;
  readonly concurrency?: number;
  readonly dryRun: boolean;
  readonly graceHours: number;
  readonly nowMs?: number;
  readonly retentionDays: number;
}

interface GcIo {
  readonly writeStderr: (text: string) => Promise<void>;
  readonly writeStdout: (text: string) => Promise<void>;
}

interface GcSummary {
  readonly deadNarinfoCount: number;
  readonly deletedNarCount: number;
  readonly dryRun: boolean;
  readonly liveNarCount: number;
  readonly liveNarinfoCount: number;
  readonly pinCount: number;
  readonly tombstonedNarCount: number;
  readonly totalBucketMiB: number;
  readonly totalNarCount: number;
  readonly totalNarinfoCount: number;
}

export type {
  CreatePinInput,
  EnvMap,
  GcIo,
  GcOptions,
  GcPlan,
  GcPlanInput,
  GcSummary,
  JsonValue,
  NarinfoIndex,
  NarinfoIndexEntry,
  NarinfoIndexParseResult,
  ObjectStore,
  ParsedNarinfo,
  PinRecord,
  R2Config,
  R2ObjectInfo,
  RetryOptions,
  SettledOutcome,
  TombstoneMap
};
