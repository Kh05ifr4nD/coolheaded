import { S3Client } from "bun";

export interface R2Config {
  accessKeyId: string;
  bucket: string;
  endpoint: string;
  secretAccessKey: string;
}

export interface R2ObjectInfo {
  eTag: string;
  key: string;
  lastModifiedMs: number;
  size: number;
}

export interface ParsedNarinfo {
  references: string[];
  storePath: string;
  url: string;
}

export interface PinRecord {
  gitRev: string;
  package: string;
  repo: string;
  rootHashes: string[];
  rootStorePaths: string[];
  schemaVersion: number;
  system: string;
  updatedAt: string;
}

export interface NarinfoIndexEntry {
  eTag: string;
  references: string[];
  url: string;
}

export interface GcPlanInput {
  allowEmptyPins: boolean;
  graceMs: number;
  narObjects: R2ObjectInfo[];
  narinfoIndex: Record<string, NarinfoIndexEntry>;
  narinfoObjects: R2ObjectInfo[];
  nowMs: number;
  pins: PinRecord[];
  previousTombstones: Record<string, string>;
  retentionMs: number;
}

export interface GcPlan {
  deadNarinfoKeys: string[];
  liveNarCount: number;
  liveNarinfoCount: number;
  narsToDelete: string[];
  nextTombstones: Record<string, string>;
  tombstonedNarCount: number;
}

const STORE_HASH_RE = /^[0-9a-z]{32}$/;
const NARINFO_KEY_RE = /^([0-9a-z]{32})\.narinfo$/;

export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function createR2ConfigFromEnv(): R2Config {
  return {
    accessKeyId: requireEnv("R2_ACCESS_KEY_ID"),
    bucket: requireEnv("R2_BUCKET"),
    endpoint: requireEnv("R2_ENDPOINT"),
    secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY")
  };
}

export function createR2Client(config: R2Config): S3Client {
  return new S3Client({
    accessKeyId: config.accessKeyId,
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: "auto",
    secretAccessKey: config.secretAccessKey
  });
}

export async function listAllObjects(s3: S3Client, prefix?: string): Promise<R2ObjectInfo[]> {
  const objects: R2ObjectInfo[] = [];
  let continuationToken: string | undefined;

  while (true) {
    const response = await s3.list({
      ...(prefix === undefined ? {} : { prefix }),
      ...(continuationToken === undefined ? {} : { continuationToken }),
      maxKeys: 1000
    });

    for (const item of response.contents ?? []) {
      const parsedMs = item.lastModified ? Date.parse(item.lastModified) : Number.NaN;
      if (!Number.isFinite(parsedMs)) {
        throw new Error(
          `Invalid LastModified timestamp on R2 object ${item.key}: ${String(item.lastModified)}`
        );
      }
      objects.push({
        eTag: item.eTag ?? "",
        key: item.key,
        lastModifiedMs: parsedMs,
        size: item.size ?? 0
      });
    }

    if (!response.isTruncated) {
      break;
    }
    if (!response.nextContinuationToken) {
      throw new Error("R2 list response was truncated without nextContinuationToken");
    }
    continuationToken = response.nextContinuationToken;
  }

  return objects;
}

export async function runConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function loop(): Promise<void> {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) {
        return;
      }
      results[current] = await worker(items[current] as T, current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => loop()));
  return results;
}

export function extractStoreHash(storePath: string): string {
  const prefix = "/nix/store/";
  if (!storePath.startsWith(prefix)) {
    throw new Error(`Expected /nix/store/... path, got: ${storePath}`);
  }
  const rest = storePath.slice(prefix.length);
  const slashIndex = rest.indexOf("/");
  const entry = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  const dashIndex = entry.indexOf("-");
  const hash = dashIndex === -1 ? entry : entry.slice(0, dashIndex);
  if (!STORE_HASH_RE.test(hash)) {
    throw new Error(`Invalid Nix store hash extracted from ${storePath}: ${hash}`);
  }
  return hash;
}

export function narinfoHashFromKey(key: string): string | null {
  const match = NARINFO_KEY_RE.exec(key);
  return match ? (match[1] ?? null) : null;
}

export function parseNarinfo(text: string, label = "narinfo"): ParsedNarinfo {
  let url = "";
  let storePath = "";
  const references: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) {
      continue;
    }
    const field = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();

    if (field === "URL") {
      url = value;
    } else if (field === "StorePath") {
      storePath = value;
    } else if (field === "References" && value.length > 0) {
      for (const token of value.split(/\s+/)) {
        const dashIndex = token.indexOf("-");
        const hash = dashIndex === -1 ? token : token.slice(0, dashIndex);
        if (!STORE_HASH_RE.test(hash)) {
          throw new Error(`Invalid reference hash in ${label}: ${token}`);
        }
        references.push(hash);
      }
    }
  }

  if (!url) {
    throw new Error(`Missing URL field in ${label}`);
  }

  return { references, storePath, url };
}

export function validatePinRecord(raw: unknown, label: string): PinRecord {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`Pin file ${label} must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj["schemaVersion"] !== 1) {
    throw new Error(`Unsupported pin schemaVersion in ${label}: ${String(obj["schemaVersion"])}`);
  }
  for (const field of ["repo", "system", "package", "gitRev", "updatedAt"] as const) {
    if (typeof obj[field] !== "string" || (obj[field] as string).length === 0) {
      throw new Error(`Pin file ${label} missing string field ${field}`);
    }
  }
  if (!Array.isArray(obj["rootHashes"]) || obj["rootHashes"].length === 0) {
    throw new Error(`Pin file ${label} must contain non-empty rootHashes`);
  }
  const rootHashes: string[] = [];
  for (const hash of obj["rootHashes"]) {
    if (typeof hash !== "string" || !STORE_HASH_RE.test(hash)) {
      throw new Error(`Pin file ${label} contains invalid rootHash: ${String(hash)}`);
    }
    rootHashes.push(hash);
  }
  if (!Array.isArray(obj["rootStorePaths"]) || obj["rootStorePaths"].length === 0) {
    throw new Error(`Pin file ${label} must contain non-empty rootStorePaths`);
  }
  const rootStorePaths: string[] = [];
  for (const storePath of obj["rootStorePaths"]) {
    if (typeof storePath !== "string" || !storePath.startsWith("/nix/store/")) {
      throw new Error(`Pin file ${label} contains invalid rootStorePath: ${String(storePath)}`);
    }
    rootStorePaths.push(storePath);
  }

  return {
    gitRev: obj["gitRev"] as string,
    package: obj["package"] as string,
    repo: obj["repo"] as string,
    rootHashes,
    rootStorePaths,
    schemaVersion: 1,
    system: obj["system"] as string,
    updatedAt: obj["updatedAt"] as string
  };
}

export function computeGcPlan(input: GcPlanInput): GcPlan {
  const {
    allowEmptyPins,
    graceMs,
    narObjects,
    narinfoIndex,
    narinfoObjects,
    nowMs,
    pins,
    previousTombstones,
    retentionMs
  } = input;

  if (!allowEmptyPins && pins.length === 0 && narinfoObjects.length > 0) {
    throw new Error(
      `Fail-closed abort: found ${narinfoObjects.length} .narinfo objects but 0 pin files under _gc/pins/`
    );
  }

  const narinfoByHash = new Map<string, R2ObjectInfo>();
  for (const obj of narinfoObjects) {
    const hash = narinfoHashFromKey(obj["key"]);
    if (hash) {
      narinfoByHash.set(hash, obj);
    }
  }

  const liveNarinfoHashes = new Set<string>();
  const queue: string[] = [];

  function enqueue(hash: string): void {
    if (!liveNarinfoHashes.has(hash)) {
      liveNarinfoHashes.add(hash);
      queue.push(hash);
    }
  }

  // 1. Fail-closed verification & seeding of all .latest pin roots
  for (const pin of pins) {
    for (const rootHash of pin.rootHashes) {
      const rootKey = `${rootHash}.narinfo`;
      if (!narinfoByHash.has(rootHash) || !narinfoIndex[rootKey]) {
        throw new Error(
          `Fail-closed abort: pinned root ${rootKey} for ${pin.repo}.${pin.system}.${pin.package} is missing from R2`
        );
      }
      enqueue(rootHash);
    }
  }

  // 2. Seed all .narinfo objects within the rolling retention window
  const retentionCutoff = nowMs - retentionMs;
  for (const [hash, obj] of narinfoByHash) {
    if (obj["lastModifiedMs"] >= retentionCutoff) {
      enqueue(hash);
    }
  }

  // 3. BFS closure reachability over References:
  const liveNarKeys = new Set<string>();
  while (queue.length > 0) {
    const hash = queue.shift() as string;
    const key = `${hash}.narinfo`;
    const entry = narinfoIndex[key];
    if (!entry) {
      throw new Error(`Fail-closed abort: missing parsed index entry for live ${key}`);
    }
    if (!entry.url) {
      throw new Error(`Fail-closed abort: empty NAR URL for live ${key}`);
    }
    liveNarKeys.add(entry.url);

    for (const refHash of entry.references) {
      if (narinfoByHash.has(refHash)) {
        enqueue(refHash);
      }
    }
  }

  // 4. Protect recently uploaded NARs (upload grace window)
  const graceCutoff = nowMs - graceMs;
  for (const nar of narObjects) {
    if (nar.lastModifiedMs >= graceCutoff) {
      liveNarKeys.add(nar.key);
    }
  }

  // 5. Compute dead .narinfo (deleted immediately in Stage 1)
  const deadNarinfoKeys: string[] = [];
  for (const [hash, obj] of narinfoByHash) {
    if (!liveNarinfoHashes.has(hash)) {
      deadNarinfoKeys.push(obj["key"]);
    }
  }
  deadNarinfoKeys.sort();

  // 6. Compute dead nar/* (2-stage tombstone deletion after graceMs)
  const nowIso = new Date(nowMs).toISOString();
  const nextTombstones: Record<string, string> = {};
  const narsToDelete: string[] = [];

  for (const nar of narObjects) {
    if (liveNarKeys.has(nar.key)) {
      continue;
    }
    const markedAt = previousTombstones[nar.key];
    const markedAtMs = markedAt ? Date.parse(markedAt) : Number.NaN;
    if (Number.isFinite(markedAtMs) && nowMs - markedAtMs >= graceMs) {
      narsToDelete.push(nar.key);
    } else {
      nextTombstones[nar.key] = Number.isFinite(markedAtMs) ? (markedAt as string) : nowIso;
    }
  }
  narsToDelete.sort();

  return {
    deadNarinfoKeys,
    liveNarCount: liveNarKeys.size,
    liveNarinfoCount: liveNarinfoHashes.size,
    narsToDelete,
    nextTombstones,
    tombstonedNarCount: Object.keys(nextTombstones).length
  };
}
