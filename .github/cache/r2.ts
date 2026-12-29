import type { ParsedNarinfo, PinRecord } from "./types.ts";
import { isRecord } from "coolheaded/core/record.ts";

const HASH_PATTERN = /^[0-9a-z]{32}$/u;
const NARINFO_SUFFIX = ".narinfo";
const NARINFO_SUFFIX_LENGTH = NARINFO_SUFFIX.length;

function extractStoreHash(storePath: string): string {
  const prefix = "/nix/store/";
  if (!storePath.startsWith(prefix)) {
    throw new Error(`Expected /nix/store/... path, got: ${storePath}`);
  }
  const storeName = storePath.slice(prefix.length).split("/")[0] ?? "";
  const hash = storeName.split("-")[0] ?? "";
  if (!HASH_PATTERN.test(hash)) {
    throw new Error(`Invalid Nix store hash extracted from ${storePath}: ${hash}`);
  }
  return hash;
}

function narinfoHashFromKey(key: string): string | null {
  if (!key.endsWith(NARINFO_SUFFIX)) {
    return null;
  }
  const hash = key.slice(0, -NARINFO_SUFFIX_LENGTH);
  return HASH_PATTERN.test(hash) ? hash : null;
}

function pinKey(repo: string, system: string, pkg: string): string {
  return `_gc/pins/${repo}.${system}.${pkg}.latest.json`;
}

function parseReferences(value: string, label: string): string[] {
  return value.split(/\s+/u).map((token) => {
    const hash = token.split("-")[0] ?? "";
    if (!HASH_PATTERN.test(hash)) {
      throw new Error(`Invalid reference hash in ${label}: ${token}`);
    }
    return hash;
  });
}

function parseNarinfo(text: string, label = "narinfo"): ParsedNarinfo {
  let fileSize = 0;
  let url = "";
  let storePath = "";
  const references: string[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const colon = line.indexOf(":");
    if (line.length > 0 && colon !== -1) {
      const field = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (field === "URL") {
        url = value;
      } else if (field === "FileSize") {
        fileSize = Number(value);
      } else if (field === "StorePath") {
        storePath = value;
      } else if (field === "References" && value.length > 0) {
        references.push(...parseReferences(value, label));
      }
    }
  }
  if (url.length === 0 || !url.startsWith("nar/")) {
    throw new Error(`Missing or invalid URL field in ${label}`);
  }
  if (storePath.length === 0) {
    throw new Error(`Missing StorePath field in ${label}`);
  }
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
    throw new Error(`Missing or invalid FileSize field in ${label}`);
  }
  return { fileSize, references, storePath, url };
}

function parseRootHashes(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Pin file ${label} must contain non-empty rootHashes`);
  }
  return value.map((hash: unknown) => {
    if (typeof hash !== "string" || !HASH_PATTERN.test(hash)) {
      throw new Error(`Pin file ${label} contains invalid rootHash: ${String(hash)}`);
    }
    return hash;
  });
}

function parseRootStorePaths(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Pin file ${label} must contain non-empty rootStorePaths`);
  }
  return value.map((storePath: unknown) => {
    if (typeof storePath !== "string" || !storePath.startsWith("/nix/store/")) {
      throw new Error(`Pin file ${label} contains invalid rootStorePath: ${String(storePath)}`);
    }
    return storePath;
  });
}

async function runConcurrent<Item, Result>(
  items: readonly Item[],
  concurrency: number,
  worker: (item: Item, index: number) => Promise<Result>
): Promise<Result[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results: Result[] = [];
  let nextIndex = 0;
  let stopped = false;
  async function processNext(): Promise<void> {
    const current = nextIndex;
    nextIndex += 1;
    const item = items[current];
    if (!stopped && item !== undefined) {
      try {
        results[current] = await worker(item, current);
      } catch (error: unknown) {
        stopped = true;
        throw error;
      }
      await processNext();
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: limit }, processNext));
  for (const outcome of workers) {
    if (outcome.status === "rejected") {
      throw outcome.reason;
    }
  }
  return results;
}

function requiredString(
  record: Readonly<Record<string, unknown>>,
  field: string,
  label: string
): string {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Pin file ${label} missing string field ${field}`);
  }
  return value;
}

function validatePinRecord(record: unknown, label: string): PinRecord {
  if (!isRecord(record)) {
    throw new TypeError(`Pin file ${label} must be a JSON object`);
  }
  const { schemaVersion } = record;
  if (schemaVersion !== 1) {
    throw new Error(`Unsupported pin schemaVersion in ${label}: ${String(schemaVersion)}`);
  }
  const rootHashes = parseRootHashes(record["rootHashes"], label);
  const rootStorePaths = parseRootStorePaths(record["rootStorePaths"], label);
  if (rootHashes.length !== rootStorePaths.length) {
    throw new Error(`Pin file ${label} rootHashes and rootStorePaths must have equal lengths`);
  }
  for (const [position, rootHash] of rootHashes.entries()) {
    const storePath = rootStorePaths[position];
    if (storePath === undefined || extractStoreHash(storePath) !== rootHash) {
      throw new Error(
        `Pin file ${label} has mismatched root hash and store path at index ${position}`
      );
    }
  }
  return {
    closureVerified: record["closureVerified"] === true,
    gitRev: requiredString(record, "gitRev", label),
    package: requiredString(record, "package", label),
    repo: requiredString(record, "repo", label),
    rootHashes,
    rootStorePaths,
    schemaVersion: 1,
    system: requiredString(record, "system", label),
    updatedAt: requiredString(record, "updatedAt", label)
  };
}

export {
  extractStoreHash,
  narinfoHashFromKey,
  parseNarinfo,
  pinKey,
  runConcurrent,
  validatePinRecord
};
