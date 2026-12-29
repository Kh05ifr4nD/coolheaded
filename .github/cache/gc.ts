import type { NarinfoIndexEntry, ObjectStore, PinRecord } from "./types.ts";
import { createR2ConfigFromEnv, createR2ObjectStore } from "./objectStore.ts";
import {
  extractStoreHash,
  narinfoHashFromKey,
  parseNarinfo,
  runConcurrent,
  validatePinRecord
} from "./r2.ts";
import { computeGcPlan } from "./plan.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { writeStdout } from "coolheadedCi/process.ts";

const DEFAULT_GRACE_HOURS = 24;
const DEFAULT_RETENTION_DAYS = 21;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const IO_CONCURRENCY = 16;
const INDEX_KEY = "_gc/index.json";
const PIN_PREFIX = "_gc/pins/";
const TOMBSTONES_KEY = "_gc/tombstones.json";

interface CliOptions {
  readonly allowEmptyPins: boolean;
  readonly dryRun: boolean;
  readonly graceHours: number;
  readonly retentionDays: number;
}

function parsePositiveNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return value;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
  let dryRun = Bun.env["GC_DRY_RUN"] === "true";
  let allowEmptyPins = Bun.env["GC_ALLOW_EMPTY_PINS"] === "true";
  let retentionDays = parsePositiveNumber(
    Bun.env["GC_RETENTION_DAYS"],
    DEFAULT_RETENTION_DAYS,
    "GC_RETENTION_DAYS"
  );
  let graceHours = parsePositiveNumber(
    Bun.env["GC_GRACE_HOURS"],
    DEFAULT_GRACE_HOURS,
    "GC_GRACE_HOURS"
  );
  for (const argument of argv) {
    if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--allow-empty-pins") {
      allowEmptyPins = true;
    } else if (argument.startsWith("--retention-days=")) {
      retentionDays = parsePositiveNumber(
        argument.slice("--retention-days=".length),
        DEFAULT_RETENTION_DAYS,
        "--retention-days"
      );
    } else if (argument.startsWith("--grace-hours=")) {
      graceHours = parsePositiveNumber(
        argument.slice("--grace-hours=".length),
        DEFAULT_GRACE_HOURS,
        "--grace-hours"
      );
    } else {
      throw new Error(`Unknown CLI argument: ${argument}`);
    }
  }
  return { allowEmptyPins, dryRun, graceHours, retentionDays };
}

function parseIndex(raw: unknown): Record<string, NarinfoIndexEntry> {
  if (!isRecord(raw)) {
    throw new TypeError("GC index must be a JSON object");
  }
  const index: Record<string, NarinfoIndexEntry> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value)) {
      throw new TypeError(`GC index entry ${key} must be an object`);
    }
    const { eTag, references, url } = value;
    if (
      typeof eTag !== "string" ||
      typeof url !== "string" ||
      !url.startsWith("nar/") ||
      !Array.isArray(references) ||
      !references.every(
        (reference: unknown): reference is string =>
          typeof reference === "string" && narinfoHashFromKey(`${reference}.narinfo`) === reference
      )
    ) {
      throw new TypeError(`GC index entry ${key} has invalid fields`);
    }
    index[key] = { eTag, references, url };
  }
  return index;
}

function parseTombstones(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) {
    throw new TypeError("GC tombstones must be a JSON object");
  }
  const tombstones: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new TypeError(`GC tombstone for ${key} must be a timestamp string`);
    }
    tombstones[key] = value;
  }
  return tombstones;
}

async function readOptionalJson(store: ObjectStore, key: string): Promise<unknown> {
  const text = await store.readText(key);
  return text === null ? {} : JSON.parse(text);
}

function parsePinJson(text: string, key: string): PinRecord {
  try {
    return validatePinRecord(JSON.parse(text), key);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw new Error(`Fail-closed abort: invalid JSON in ${key}: ${String(error)}`, {
      cause: error
    });
  }
}

async function loadPins(
  store: ObjectStore,
  pinObjects: readonly { readonly key: string }[]
): Promise<PinRecord[]> {
  return await runConcurrent(pinObjects, IO_CONCURRENCY, async (object) => {
    const text = await store.readText(object.key);
    if (text === null) {
      throw new Error(`Fail-closed abort: pin file ${object.key} disappeared from R2`);
    }
    return parsePinJson(text, object.key);
  });
}

async function refreshIndex(
  store: ObjectStore,
  narinfoObjects: readonly { readonly eTag: string; readonly key: string }[],
  cachedIndex: Readonly<Record<string, NarinfoIndexEntry>>
): Promise<Record<string, NarinfoIndexEntry>> {
  const currentIndex: Record<string, NarinfoIndexEntry> = {};
  const toFetch = narinfoObjects.filter((object) => {
    const cached = cachedIndex[object.key];
    if (object.eTag.length > 0 && cached !== undefined && cached.eTag === object.eTag) {
      currentIndex[object.key] = cached;
      return false;
    }
    return true;
  });
  await runConcurrent(toFetch, IO_CONCURRENCY, async (object) => {
    const text = await store.readText(object.key);
    if (text === null) {
      throw new Error(`Fail-closed abort: ${object.key} disappeared from R2`);
    }
    const parsed = parseNarinfo(text, object.key);
    const narinfoHash = narinfoHashFromKey(object.key);
    if (narinfoHash === null || extractStoreHash(parsed.storePath) !== narinfoHash) {
      throw new Error(`Fail-closed abort: StorePath hash does not match ${object.key}`);
    }
    currentIndex[object.key] = {
      eTag: object.eTag,
      references: parsed.references,
      url: parsed.url
    };
  });
  return currentIndex;
}

async function runGc(
  store: ObjectStore,
  options: CliOptions,
  nowMs = Date.now()
): Promise<Readonly<Record<string, number | boolean>>> {
  const objects = await store.list();
  const pinObjects = objects.filter(
    (object) => object.key.startsWith(PIN_PREFIX) && object.key.endsWith(".json")
  );
  const narinfoObjects = objects.filter((object) => narinfoHashFromKey(object.key) !== null);
  const narObjects = objects.filter((object) => object.key.startsWith("nar/"));
  const pins = await loadPins(store, pinObjects);
  const cachedIndex = parseIndex(await readOptionalJson(store, INDEX_KEY));
  const currentIndex = await refreshIndex(store, narinfoObjects, cachedIndex);
  const previousTombstones = parseTombstones(await readOptionalJson(store, TOMBSTONES_KEY));
  const plan = computeGcPlan({
    allowEmptyPins: options.allowEmptyPins,
    graceMs: options.graceHours * HOUR_MS,
    narObjects,
    narinfoIndex: currentIndex,
    narinfoObjects,
    nowMs,
    pins,
    previousTombstones,
    retentionMs: options.retentionDays * DAY_MS
  });
  if (!options.dryRun) {
    // An archive can be removed only after every expired metadata deletion succeeds.
    await runConcurrent(plan.deadNarinfoKeys, IO_CONCURRENCY, (key) => store.delete(key));
    await runConcurrent(plan.narsToDelete, IO_CONCURRENCY, (key) => store.delete(key));
    const deletedKeys = new Set(plan.deadNarinfoKeys);
    const nextIndex = Object.fromEntries(
      Object.entries(currentIndex).filter(
        ([key]: readonly [string, NarinfoIndexEntry]) => !deletedKeys.has(key)
      )
    );
    if (!Bun.deepEquals(cachedIndex, nextIndex, true)) {
      await store.writeText(INDEX_KEY, `${JSON.stringify(nextIndex)}\n`, "application/json");
    }
    if (!Bun.deepEquals(previousTombstones, plan.nextTombstones, true)) {
      await store.writeText(
        TOMBSTONES_KEY,
        `${JSON.stringify(plan.nextTombstones)}\n`,
        "application/json"
      );
    }
  }
  const totalBytes = objects.reduce((sum, object) => sum + object.size, 0);
  return {
    deadNarinfoCount: plan.deadNarinfoKeys.length,
    deletedNarCount: options.dryRun ? 0 : plan.narsToDelete.length,
    dryRun: options.dryRun,
    liveNarCount: plan.liveNarCount,
    liveNarinfoCount: plan.liveNarinfoCount,
    pinCount: pins.length,
    plannedNarDeletionCount: plan.narsToDelete.length,
    tombstonedNarCount: plan.tombstonedNarCount,
    totalBucketMiB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    totalNarCount: narObjects.length,
    totalNarinfoCount: narinfoObjects.length
  };
}

async function main(): Promise<void> {
  const options = parseCliOptions(Bun.argv.slice(2));
  const summary = await runGc(createR2ObjectStore(createR2ConfigFromEnv()), options);
  await writeStdout(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  void main();
}

export { runGc };
