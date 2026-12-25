import {
  DEFAULT_IO_CONCURRENCY,
  createR2ObjectStore,
  readR2ConfigFromEnv,
  runBounded,
  runBoundedSettled
} from "./objectStore.ts";
import type {
  EnvMap,
  GcIo,
  GcOptions,
  GcSummary,
  NarinfoIndex,
  NarinfoIndexEntry,
  ObjectStore,
  PinRecord,
  R2ObjectInfo,
  TombstoneMap
} from "./types.ts";
import {
  INDEX_KEY,
  PIN_PREFIX,
  TOMBSTONES_KEY,
  narinfoHashFromKey,
  parseNarinfo,
  parseNarinfoIndex,
  parsePinRecord,
  parseTombstones,
  serializeCanonicalJson
} from "./nixCache.ts";
import { writeStderr, writeStdout } from "coolheadedCi/process.ts";
import { computeGcPlan } from "./plan.ts";

const DEFAULT_RETENTION_DAYS = 21;
const DEFAULT_GRACE_HOURS = 24;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const BYTES_PER_MIB = 1_048_576;

interface DeleteExecutionParams {
  readonly concurrency: number;
  readonly currentIndex: NarinfoIndex;
  readonly deadNarinfoKeys: readonly string[];
  readonly narsToDelete: readonly string[];
  readonly nextTombstones: TombstoneMap;
  readonly nowIso: string;
  readonly previousTombstones: TombstoneMap;
  readonly rawIndexText: string | null;
  readonly rawTombstonesText: string | null;
}

interface DeleteExecutionResult {
  readonly failedNarKeys: readonly string[];
  readonly failedNarinfoKeys: readonly string[];
  readonly failureMessages: readonly string[];
}

const defaultGcIo: GcIo = {
  writeStderr,
  writeStdout
};

function parseNonNegativeNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return value;
}

function parseGcOptions(argv: readonly string[], env: EnvMap = Bun.env): GcOptions {
  let dryRun = env["GC_DRY_RUN"] === "true";
  let allowEmptyPins = env["GC_ALLOW_EMPTY_PINS"] === "true";
  let retentionDays = parseNonNegativeNumber(
    env["GC_RETENTION_DAYS"],
    DEFAULT_RETENTION_DAYS,
    "GC_RETENTION_DAYS"
  );
  let graceHours = parseNonNegativeNumber(
    env["GC_GRACE_HOURS"],
    DEFAULT_GRACE_HOURS,
    "GC_GRACE_HOURS"
  );

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--allow-empty-pins") {
      allowEmptyPins = true;
    } else if (arg.startsWith("--retention-days=")) {
      retentionDays = parseNonNegativeNumber(
        arg.slice("--retention-days=".length),
        DEFAULT_RETENTION_DAYS,
        "--retention-days"
      );
    } else if (arg.startsWith("--grace-hours=")) {
      graceHours = parseNonNegativeNumber(
        arg.slice("--grace-hours=".length),
        DEFAULT_GRACE_HOURS,
        "--grace-hours"
      );
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { allowEmptyPins, dryRun, graceHours, retentionDays };
}

async function loadPins(
  store: ObjectStore,
  pinObjects: readonly R2ObjectInfo[],
  concurrency: number
): Promise<readonly PinRecord[]> {
  const pins = await runBounded(
    pinObjects,
    concurrency,
    async (obj: R2ObjectInfo): Promise<PinRecord> => {
      const rawText = await store.getText(obj.key);
      if (rawText === null) {
        throw new Error(`Fail-closed abort: pin file ${obj.key} vanished during GC`);
      }
      return parsePinRecord(rawText, obj.key);
    }
  );
  return pins;
}

async function loadAndRefreshNarinfoIndex(
  store: ObjectStore,
  narinfoObjects: readonly R2ObjectInfo[],
  concurrency: number,
  io: GcIo
): Promise<{
  readonly currentIndex: NarinfoIndex;
  readonly rawIndexText: string | null;
}> {
  const rawIndexText = await store.getText(INDEX_KEY);
  let cachedIndex: NarinfoIndex = {};
  if (rawIndexText !== null) {
    const parsedIndex = parseNarinfoIndex(rawIndexText);
    if (parsedIndex.ok) {
      cachedIndex = parsedIndex.index;
    } else {
      await io.writeStderr(
        `Warning: ${INDEX_KEY} is corrupted (${parsedIndex.reason}); rebuilding from .narinfo objects`
      );
    }
  }

  const currentIndex: Record<string, NarinfoIndexEntry> = {};
  const toFetch: R2ObjectInfo[] = [];
  for (const obj of narinfoObjects) {
    const existing = cachedIndex[obj.key];
    if (existing !== undefined && existing.eTag === obj.eTag && existing.url.length > 0) {
      currentIndex[obj.key] = existing;
    } else {
      toFetch.push(obj);
    }
  }

  if (toFetch.length > 0) {
    await io.writeStdout(
      `Fetching ${toFetch.length} new/changed .narinfo metadata files (cached=${narinfoObjects.length - toFetch.length})`
    );
    await runBounded(toFetch, concurrency, async (obj: R2ObjectInfo): Promise<void> => {
      const text = await store.getText(obj.key);
      if (text === null) {
        throw new Error(
          `Fail-closed abort: missing .narinfo object ${obj.key} during metadata fetch`
        );
      }
      const parsed = parseNarinfo(text, obj.key);
      currentIndex[obj.key] = {
        eTag: obj.eTag,
        references: parsed.references,
        url: parsed.url
      };
    });
  }

  return { currentIndex, rawIndexText };
}

async function executeDeletionsAndPersist(
  store: ObjectStore,
  params: DeleteExecutionParams,
  io: GcIo
): Promise<DeleteExecutionResult> {
  const updatedIndex: Record<string, NarinfoIndexEntry> = { ...params.currentIndex };
  const failedNarinfoKeys: string[] = [];
  const failedNarKeys: string[] = [];
  const failureMessages: string[] = [];

  if (params.deadNarinfoKeys.length > 0) {
    await io.writeStdout(`Deleting ${params.deadNarinfoKeys.length} dead .narinfo files...`);
    const outcomes = await runBoundedSettled(
      params.deadNarinfoKeys,
      params.concurrency,
      async (key: string): Promise<void> => {
        await store.delete(key);
      }
    );
    for (const [index, outcome] of outcomes.entries()) {
      const key = params.deadNarinfoKeys[index];
      if (key !== undefined) {
        if (outcome.ok) {
          Reflect.deleteProperty(updatedIndex, key);
        } else {
          failedNarinfoKeys.push(key);
          failureMessages.push(`narinfo ${key}: ${String(outcome.error)}`);
        }
      }
    }
  }

  const persistedTombstones: Record<string, string> = { ...params.nextTombstones };
  if (params.narsToDelete.length > 0) {
    await io.writeStdout(`Deleting ${params.narsToDelete.length} tombstoned dead NAR files...`);
    const outcomes = await runBoundedSettled(
      params.narsToDelete,
      params.concurrency,
      async (key: string): Promise<void> => {
        await store.delete(key);
      }
    );
    for (const [index, outcome] of outcomes.entries()) {
      const key = params.narsToDelete[index];
      if (key !== undefined && !outcome.ok) {
        failedNarKeys.push(key);
        persistedTombstones[key] = params.previousTombstones[key] ?? params.nowIso;
        failureMessages.push(`nar ${key}: ${String(outcome.error)}`);
      }
    }
  }

  const nextIndexText = serializeCanonicalJson(updatedIndex);
  if (params.rawIndexText !== nextIndexText) {
    await store.putText(INDEX_KEY, nextIndexText, "application/json");
  }

  const nextTombstonesText = serializeCanonicalJson(persistedTombstones, 2);
  if (params.rawTombstonesText !== nextTombstonesText) {
    await store.putText(TOMBSTONES_KEY, nextTombstonesText, "application/json");
  }

  return { failedNarKeys, failedNarinfoKeys, failureMessages };
}

async function runGc(
  store: ObjectStore,
  options: GcOptions,
  io: GcIo = defaultGcIo
): Promise<GcSummary> {
  const concurrency = options.concurrency ?? DEFAULT_IO_CONCURRENCY;
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  await io.writeStdout(
    `Starting R2 Nix cache GC (dryRun=${options.dryRun}, retentionDays=${options.retentionDays}, graceHours=${options.graceHours})`
  );

  const allObjects = await store.list();
  const pinObjects = allObjects.filter(
    (obj: R2ObjectInfo): boolean => obj.key.startsWith(PIN_PREFIX) && obj.key.endsWith(".json")
  );
  const narinfoObjects = allObjects.filter(
    (obj: R2ObjectInfo): boolean => narinfoHashFromKey(obj.key) !== null
  );
  const narObjects = allObjects.filter((obj: R2ObjectInfo): boolean => obj.key.startsWith("nar/"));

  const pins = await loadPins(store, pinObjects, concurrency);
  const { currentIndex, rawIndexText } = await loadAndRefreshNarinfoIndex(
    store,
    narinfoObjects,
    concurrency,
    io
  );

  const rawTombstonesText = await store.getText(TOMBSTONES_KEY);
  const previousTombstones: TombstoneMap =
    rawTombstonesText === null ? {} : parseTombstones(rawTombstonesText);

  const plan = computeGcPlan({
    allowEmptyPins: options.allowEmptyPins,
    graceMs: options.graceHours * MS_PER_HOUR,
    narObjects,
    narinfoIndex: currentIndex,
    narinfoObjects,
    nowMs,
    pins,
    previousTombstones,
    retentionMs: options.retentionDays * MS_PER_DAY
  });

  if (!options.dryRun) {
    const deleteResult = await executeDeletionsAndPersist(
      store,
      {
        concurrency,
        currentIndex,
        deadNarinfoKeys: plan.deadNarinfoKeys,
        narsToDelete: plan.narsToDelete,
        nextTombstones: plan.nextTombstones,
        nowIso,
        previousTombstones,
        rawIndexText,
        rawTombstonesText
      },
      io
    );
    if (deleteResult.failureMessages.length > 0) {
      throw new Error(
        `GC deletion completed with ${deleteResult.failureMessages.length} failure(s): ${deleteResult.failureMessages.join("; ")}`
      );
    }
  }

  let totalBytes = 0;
  for (const obj of allObjects) {
    totalBytes += obj.size;
  }

  const summary: GcSummary = {
    deadNarinfoCount: plan.deadNarinfoKeys.length,
    deletedNarCount: plan.narsToDelete.length,
    dryRun: options.dryRun,
    liveNarCount: plan.liveNarCount,
    liveNarinfoCount: plan.liveNarinfoCount,
    pinCount: pins.length,
    tombstonedNarCount: plan.tombstonedNarCount,
    totalBucketMiB: Number((totalBytes / BYTES_PER_MIB).toFixed(2)),
    totalNarCount: narObjects.length,
    totalNarinfoCount: narinfoObjects.length
  };
  await io.writeStdout(JSON.stringify(summary, null, 2));
  return summary;
}

async function main(): Promise<void> {
  const options = parseGcOptions(Bun.argv.slice(2), Bun.env);
  const store = createR2ObjectStore(readR2ConfigFromEnv(Bun.env));
  await runGc(store, options, defaultGcIo);
}

if (import.meta.main) {
  void main();
}

export { parseGcOptions, runGc };
export type { GcIo, GcOptions, GcSummary } from "./types.ts";
