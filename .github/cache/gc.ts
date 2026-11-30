import {
  computeGcPlan,
  createR2Client,
  createR2ConfigFromEnv,
  listAllObjects,
  type NarinfoIndexEntry,
  narinfoHashFromKey,
  parseNarinfo,
  type PinRecord,
  runConcurrent,
  validatePinRecord
} from "./r2.ts";

const INDEX_KEY = "_gc/index.json";
const TOMBSTONES_KEY = "_gc/tombstones.json";
const PIN_PREFIX = "_gc/pins/";
const IO_CONCURRENCY = 16;

interface CliOptions {
  allowEmptyPins: boolean;
  dryRun: boolean;
  graceHours: number;
  retentionDays: number;
}

function parsePositiveNumber(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return value;
}

function parseCliOptions(argv: string[]): CliOptions {
  let dryRun = process.env.GC_DRY_RUN === "true";
  let allowEmptyPins = process.env.GC_ALLOW_EMPTY_PINS === "true";
  let retentionDays = parsePositiveNumber(process.env.GC_RETENTION_DAYS, 21, "GC_RETENTION_DAYS");
  let graceHours = parsePositiveNumber(process.env.GC_GRACE_HOURS, 24, "GC_GRACE_HOURS");

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--allow-empty-pins") {
      allowEmptyPins = true;
    } else if (arg.startsWith("--retention-days=")) {
      retentionDays = parsePositiveNumber(
        arg.slice("--retention-days=".length),
        21,
        "--retention-days"
      );
    } else if (arg.startsWith("--grace-hours=")) {
      graceHours = parsePositiveNumber(arg.slice("--grace-hours=".length), 24, "--grace-hours");
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { allowEmptyPins, dryRun, graceHours, retentionDays };
}

async function readOptionalJson<T>(
  s3: ReturnType<typeof createR2Client>,
  key: string,
  fallback: T
): Promise<T> {
  if (!(await s3.exists(key))) {
    return fallback;
  }
  const text = await s3.file(key).text();
  return JSON.parse(text) as T;
}

async function main(): Promise<void> {
  const options = parseCliOptions(Bun.argv.slice(2));
  const r2Config = createR2ConfigFromEnv();
  const s3 = createR2Client(r2Config);
  const nowMs = Date.now();

  console.log(
    `Starting R2 Nix cache GC (dryRun=${options.dryRun}, retentionDays=${options.retentionDays}, graceHours=${options.graceHours})`
  );

  const allObjects = await listAllObjects(s3);
  const pinObjects = allObjects.filter(
    (obj) => obj.key.startsWith(PIN_PREFIX) && obj.key.endsWith(".json")
  );
  const narinfoObjects = allObjects.filter((obj) => narinfoHashFromKey(obj.key) !== null);
  const narObjects = allObjects.filter((obj) => obj.key.startsWith("nar/"));

  // 1. Load & strictly validate all pin files (fail-closed)
  const pins: PinRecord[] = await runConcurrent(pinObjects, IO_CONCURRENCY, async (obj) => {
    const rawText = await s3.file(obj.key).text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      throw new Error(`Fail-closed abort: invalid JSON in ${obj.key}: ${String(error)}`);
    }
    return validatePinRecord(parsed, obj.key);
  });

  // 2. Load incremental narinfo index and refresh missing/changed entries
  const cachedIndex = await readOptionalJson<Record<string, NarinfoIndexEntry>>(s3, INDEX_KEY, {});
  const currentIndex: Record<string, NarinfoIndexEntry> = {};
  const toFetch = narinfoObjects.filter((obj) => {
    const existing = cachedIndex[obj.key];
    if (existing && existing.eTag === obj.eTag && existing.url) {
      currentIndex[obj.key] = existing;
      return false;
    }
    return true;
  });

  if (toFetch.length > 0) {
    console.log(
      `Fetching ${toFetch.length} new/changed .narinfo metadata files (cached=${narinfoObjects.length - toFetch.length})`
    );
    await runConcurrent(toFetch, IO_CONCURRENCY, async (obj) => {
      const text = await s3.file(obj.key).text();
      const parsed = parseNarinfo(text, obj.key);
      currentIndex[obj.key] = {
        eTag: obj.eTag,
        references: parsed.references,
        url: parsed.url
      };
    });
  }

  // 3. Load previous tombstones
  const previousTombstones = await readOptionalJson<Record<string, string>>(s3, TOMBSTONES_KEY, {});

  // 4. Compute fail-closed GC plan
  const plan = computeGcPlan({
    allowEmptyPins: options.allowEmptyPins,
    graceMs: options.graceHours * 3_600_000,
    narObjects,
    narinfoIndex: currentIndex,
    narinfoObjects,
    nowMs,
    pins,
    previousTombstones,
    retentionMs: options.retentionDays * 86_400_000
  });

  // 5. Execute 2-stage deletions (dead .narinfo first, then matured dead .nar)
  if (!options.dryRun) {
    if (plan.deadNarinfoKeys.length > 0) {
      console.log(`Deleting ${plan.deadNarinfoKeys.length} dead .narinfo files...`);
      await runConcurrent(plan.deadNarinfoKeys, IO_CONCURRENCY, async (key) => {
        await s3.file(key).delete();
        delete currentIndex[key];
      });
    }

    if (plan.narsToDelete.length > 0) {
      console.log(`Deleting ${plan.narsToDelete.length} tombstoned dead NAR files...`);
      await runConcurrent(plan.narsToDelete, IO_CONCURRENCY, async (key) => {
        await s3.file(key).delete();
      });
    }

    await s3
      .file(INDEX_KEY)
      .write(`${JSON.stringify(currentIndex)}\n`, { type: "application/json" });
    await s3
      .file(TOMBSTONES_KEY)
      .write(`${JSON.stringify(plan.nextTombstones, null, 2)}\n`, { type: "application/json" });
  }

  const totalBytes = allObjects.reduce((sum, obj) => sum + obj.size, 0);
  const summary = {
    deadNarinfoCount: plan.deadNarinfoKeys.length,
    deletedNarCount: plan.narsToDelete.length,
    dryRun: options.dryRun,
    liveNarCount: plan.liveNarCount,
    liveNarinfoCount: plan.liveNarinfoCount,
    pinCount: pins.length,
    tombstonedNarCount: plan.tombstonedNarCount,
    totalBucketMiB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    totalNarCount: narObjects.length,
    totalNarinfoCount: narinfoObjects.length
  };
  console.log(JSON.stringify(summary, null, 2));
}

await main();
