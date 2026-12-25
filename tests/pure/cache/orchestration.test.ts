import type { GcIo, ObjectStore, R2ObjectInfo } from "coolheadedCache/types.ts";
import {
  INDEX_KEY,
  NIX_CACHE_INFO_KEY,
  TOMBSTONES_KEY,
  createPinRecord,
  pinKeyFor,
  serializeCanonicalJson
} from "coolheadedCache/nixCache.ts";
import { assertAsyncProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "coolheadedTestSupport/assert.ts";
import {
  deleteIdempotent,
  isNotFoundError,
  isRetryableR2Error,
  withRetry
} from "coolheadedCache/objectStore.ts";
import { describe, test } from "bun:test";
import { ensureNixCacheInfo, runPush, selectPackagesToPublish } from "coolheadedCache/push.ts";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import fc from "fast-check";
import { runGc } from "coolheadedCache/gc.ts";

const FILE = "tests/pure/cache/orchestration.test.ts";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BASE_NOW_MS = Date.parse("2026-11-30T04:00:00.000Z");
const HASH_PADDING = 32;
const RADIX_BASE36 = 36;
const DEFAULT_RETENTION_DAYS = 21;
const DEFAULT_GRACE_HOURS = 24;
const OLD_AGE_DAYS = 45;
const MATURED_TOMBSTONE_HOURS = 30;
const RETRY_BASE_DELAY_MS = 50;
const RETRY_MAX_DELAY_MS = 500;

interface StoredObject {
  readonly content: string;
  readonly eTag: string;
  readonly lastModifiedMs: number;
}

interface MemoryStoreOptions {
  readonly permanentDeleteFailures?: readonly string[];
  readonly transientFailQuota?: readonly (readonly [string, number])[];
}

interface FixtureOptions {
  readonly corruptIndex?: boolean;
  readonly corruptTombstones?: boolean;
}

interface SeedEntry {
  readonly content: string;
  readonly eTag?: string;
  readonly key: string;
  readonly lastModifiedMs: number;
}

async function noopSleep(_delayMs: number): Promise<void> {
  await Promise.resolve();
}

class MemoryObjectStore implements ObjectStore {
  public readonly objects = new Map<string, StoredObject>();
  public putCount = 0;
  public getCount = 0;
  public existsCount = 0;
  private versionCounter = 0;
  private readonly nowMs: number;
  private readonly permanentDeleteFailures: ReadonlySet<string>;
  private readonly transientFailQuota: Map<string, number>;

  public constructor(nowMs: number, options: MemoryStoreOptions = {}) {
    this.nowMs = nowMs;
    this.permanentDeleteFailures = new Set(options.permanentDeleteFailures);
    this.transientFailQuota = new Map(options.transientFailQuota);
  }

  public seed(key: string, content: string, lastModifiedMs: number, eTag?: string): void {
    this.versionCounter += 1;
    this.objects.set(key, {
      content,
      eTag: eTag ?? `"v${this.versionCounter}"`,
      lastModifiedMs
    });
  }

  public seedAll(entries: readonly SeedEntry[]): void {
    for (const entry of entries) {
      this.seed(entry.key, entry.content, entry.lastModifiedMs, entry.eTag);
    }
  }

  private maybeInjectTransient(opKey: string): void {
    const remaining = this.transientFailQuota.get(opKey) ?? 0;
    if (remaining > 0) {
      this.transientFailQuota.set(opKey, remaining - 1);
      throw new Error("UnknownError: <html><title>502 Bad Gateway</title></html>");
    }
  }

  public async delete(key: string): Promise<void> {
    await withRetry(
      async (): Promise<void> => {
        await Promise.resolve();
        if (this.permanentDeleteFailures.has(key)) {
          throw new Error(`AccessDenied: 403 forbidden deleting ${key}`);
        }
        this.maybeInjectTransient(`delete:${key}`);
        this.objects.delete(key);
      },
      { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
    );
  }

  public async exists(key: string): Promise<boolean> {
    const found = await withRetry(
      async (): Promise<boolean> => {
        await Promise.resolve();
        this.existsCount += 1;
        this.maybeInjectTransient(`exists:${key}`);
        return this.objects.has(key);
      },
      { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
    );
    return found;
  }

  public async getText(key: string): Promise<string | null> {
    const text = await withRetry(
      async (): Promise<string | null> => {
        await Promise.resolve();
        this.getCount += 1;
        this.maybeInjectTransient(`get:${key}`);
        const entry = this.objects.get(key);
        return entry === undefined ? null : entry.content;
      },
      { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
    );
    return text;
  }

  public async list(prefix?: string): Promise<readonly R2ObjectInfo[]> {
    const items = await withRetry(
      async (): Promise<readonly R2ObjectInfo[]> => {
        await Promise.resolve();
        this.maybeInjectTransient("list");
        const result: R2ObjectInfo[] = [];
        for (const [key, entry] of this.objects) {
          if (prefix === undefined || key.startsWith(prefix)) {
            result.push({
              eTag: entry.eTag,
              key,
              lastModifiedMs: entry.lastModifiedMs,
              size: entry.content.length
            });
          }
        }
        return result;
      },
      { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
    );
    return items;
  }

  public async putText(key: string, content: string, _contentType: string): Promise<void> {
    await withRetry(
      async (): Promise<void> => {
        await Promise.resolve();
        this.maybeInjectTransient(`put:${key}`);
        this.putCount += 1;
        this.versionCounter += 1;
        this.objects.set(key, {
          content,
          eTag: `"v${this.versionCounter}"`,
          lastModifiedMs: this.nowMs
        });
      },
      { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
    );
  }
}

function makeHash(index: number): string {
  return index.toString(RADIX_BASE36).padStart(HASH_PADDING, "0");
}

function makeNarinfoText(hash: string, refs: readonly string[] = []): string {
  const lines = [
    `StorePath: /nix/store/${hash}-pkg`,
    `URL: nar/${hash}.nar.zst`,
    "Compression: zstd"
  ];
  if (refs.length > 0) {
    lines.push(`References: ${refs.map((ref: string): string => `${ref}-dep`).join(" ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function createSilentIo(): {
  readonly io: GcIo;
  readonly stderr: string[];
  readonly stdout: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      writeStderr: async (text: string): Promise<void> => {
        await Promise.resolve();
        stderr.push(text);
      },
      writeStdout: async (text: string): Promise<void> => {
        await Promise.resolve();
        stdout.push(text);
      }
    },
    stderr,
    stdout
  };
}

function buildFixtureEntries(
  nowMs: number,
  options: FixtureOptions = {}
): {
  readonly deadHash: string;
  readonly entries: readonly SeedEntry[];
  readonly liveHash: string;
  readonly maturedNar: string;
} {
  const liveHash = makeHash(1);
  const deadHash = makeHash(2);
  const maturedNar = `nar/${makeHash(3)}.nar.zst`;
  const oldMs = nowMs - OLD_AGE_DAYS * DAY_MS;

  const pin = createPinRecord({
    gitRev: "1234567",
    package: "demoPkg",
    repo: "coolheaded",
    rootStorePaths: [`/nix/store/${liveHash}-demoPkg`],
    system: "x86_64-linux",
    updatedAt: new Date(oldMs).toISOString()
  });

  const entries: SeedEntry[] = [
    {
      content: serializeCanonicalJson({ ...pin }, 2),
      key: pinKeyFor("coolheaded", "x86_64-linux", "demoPkg"),
      lastModifiedMs: oldMs
    },
    { content: makeNarinfoText(liveHash), key: `${liveHash}.narinfo`, lastModifiedMs: oldMs },
    { content: "live-payload", key: `nar/${liveHash}.nar.zst`, lastModifiedMs: oldMs },
    { content: makeNarinfoText(deadHash), key: `${deadHash}.narinfo`, lastModifiedMs: oldMs },
    { content: "dead-payload", key: `nar/${deadHash}.nar.zst`, lastModifiedMs: oldMs },
    { content: "matured-orphan", key: maturedNar, lastModifiedMs: oldMs }
  ];

  if (options.corruptIndex === true) {
    entries.push({ content: "{not valid json", key: INDEX_KEY, lastModifiedMs: oldMs });
  }
  if (options.corruptTombstones === true) {
    entries.push({ content: "{not valid json", key: TOMBSTONES_KEY, lastModifiedMs: oldMs });
  } else {
    entries.push({
      content: serializeCanonicalJson(
        { [maturedNar]: new Date(nowMs - MATURED_TOMBSTONE_HOURS * HOUR_MS).toISOString() },
        2
      ),
      key: TOMBSTONES_KEY,
      lastModifiedMs: oldMs
    });
  }

  return { deadHash, entries, liveHash, maturedNar };
}

describe("withRetry and error classification", (): void => {
  const retryMachineName =
    "retries transient R2 errors up to budget and fails fast on permanent errors";
  test(retryMachineName, async (): Promise<void> => {
    await assertAsyncProperty(
      defineReplayTarget(FILE, retryMachineName),
      fc.asyncProperty(
        fc.integer({ max: 4, min: 0 }),
        fc.constantFrom(
          "UnknownError: 502 Bad Gateway",
          "ServiceUnavailable: 503 Service Unavailable",
          "SlowDown",
          "ECONNRESET",
          "522 Connection timed out"
        ),
        async (transientCount: number, transientMessage: string): Promise<void> => {
          let attempts = 0;
          const delays: number[] = [];
          const result = await withRetry(
            async (): Promise<string> => {
              await Promise.resolve();
              attempts += 1;
              if (attempts <= transientCount) {
                throw new Error(transientMessage);
              }
              return "recovered";
            },
            {
              baseDelayMs: RETRY_BASE_DELAY_MS,
              maxAttempts: 5,
              maxDelayMs: RETRY_MAX_DELAY_MS,
              random: (): number => 1,
              sleep: async (delayMs: number): Promise<void> => {
                await Promise.resolve();
                delays.push(delayMs);
              }
            }
          );

          assertEquals(result, "recovered");
          assertEquals(attempts, transientCount + 1);
          assertEquals(delays.length, transientCount);
          for (const delay of delays) {
            assertEquals(delay <= RETRY_MAX_DELAY_MS, true);
          }
        }
      )
    );

    assertEquals(isNotFoundError(new Error("NoSuchKey: missing")), true);
    assertEquals(isRetryableR2Error(new Error("NoSuchKey: missing")), false);
    assertEquals(isRetryableR2Error(new Error("AccessDenied: 403")), false);
    assertEquals(isRetryableR2Error(new SyntaxError("Unexpected token")), false);
    assertEquals(isRetryableR2Error(new Error("Fail-closed abort: 0 pins")), false);

    let permanentAttempts = 0;
    await assertRejects(
      async (): Promise<void> => {
        await withRetry(
          async (): Promise<void> => {
            await Promise.resolve();
            permanentAttempts += 1;
            throw new Error("AccessDenied: 403 Forbidden");
          },
          { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
        );
      },
      Error,
      "AccessDenied"
    );
    assertEquals(permanentAttempts, 1);
  });

  const headAndStatusRegexName =
    "retries Bun HEAD UnknownError and does not misclassify -404-/-403-/-400- paths on 502";
  test(headAndStatusRegexName, async (): Promise<void> => {
    await assertAsyncProperty(
      defineReplayTarget(FILE, headAndStatusRegexName),
      fc.asyncProperty(
        fc.constantFrom("-404-", "-403-", "-400-"),
        fc.integer({ max: 3, min: 1 }),
        async (codeFragment: string, failCount: number): Promise<void> => {
          const pathWithDigits = `nar/pkg${codeFragment}artifact.nar.zst`;
          const gatewayError = new Error(`GET ${pathWithDigits} failed: 502 Bad Gateway`);
          assertEquals(isNotFoundError(gatewayError), false);
          assertEquals(isRetryableR2Error(gatewayError), true);

          let pathAttempts = 0;
          const recovered = await withRetry(
            async (): Promise<string> => {
              await Promise.resolve();
              pathAttempts += 1;
              if (pathAttempts <= failCount) {
                throw gatewayError;
              }
              return pathWithDigits;
            },
            { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
          );
          assertEquals(recovered, pathWithDigits);
          assertEquals(pathAttempts, failCount + 1);

          const bunHead502 = Object.assign(new Error("an unexpected error has occurred"), {
            code: "UnknownError",
            name: "S3Error"
          });
          assertEquals(isNotFoundError(bunHead502), false);
          assertEquals(isRetryableR2Error(bunHead502), true);

          let headAttempts = 0;
          const existsResult = await withRetry(
            async (): Promise<boolean> => {
              await Promise.resolve();
              headAttempts += 1;
              if (headAttempts <= failCount) {
                throw bunHead502;
              }
              return true;
            },
            { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
          );
          assertEquals(existsResult, true);
          assertEquals(headAttempts, failCount + 1);
        }
      )
    );
  });

  test("deleteIdempotent succeeds when retry after 502 observes NoSuchKey", async (): Promise<void> => {
    let attempts = 0;
    await deleteIdempotent(
      async (): Promise<void> => {
        await Promise.resolve();
        attempts += 1;
        if (attempts === 1) {
          throw new Error("UnknownError: <html><title>502 Bad Gateway</title></html>");
        }
        throw Object.assign(new Error("The specified key does not exist"), {
          code: "NoSuchKey",
          name: "S3Error"
        });
      },
      { baseDelayMs: 0, maxAttempts: 5, maxDelayMs: 0, sleep: noopSleep }
    );
    assertEquals(attempts, 2);
  });
});

describe("runGc fault injection and persistence invariants", (): void => {
  const transientGcName =
    "produces identical state under transient 502 faults and skips steady-state writes";
  test(transientGcName, async (): Promise<void> => {
    await assertAsyncProperty(
      defineReplayTarget(FILE, transientGcName),
      fc.asyncProperty(
        fc.integer({ max: 3, min: 0 }),
        fc.integer({ max: 3, min: 0 }),
        fc.integer({ max: 3, min: 0 }),
        async (listFaults: number, getFaults: number, deleteFaults: number): Promise<void> => {
          const fixture = buildFixtureEntries(BASE_NOW_MS);
          const cleanStore = new MemoryObjectStore(BASE_NOW_MS);
          cleanStore.seedAll(fixture.entries);
          const cleanIo = createSilentIo();
          const cleanSummary = await runGc(
            cleanStore,
            {
              allowEmptyPins: false,
              dryRun: false,
              graceHours: DEFAULT_GRACE_HOURS,
              nowMs: BASE_NOW_MS,
              retentionDays: DEFAULT_RETENTION_DAYS
            },
            cleanIo.io
          );

          const faultyStore = new MemoryObjectStore(BASE_NOW_MS, {
            transientFailQuota: [
              ["list", listFaults],
              [`get:${fixture.deadHash}.narinfo`, getFaults],
              [`delete:${fixture.maturedNar}`, deleteFaults]
            ]
          });
          faultyStore.seedAll(fixture.entries);
          const faultyIo = createSilentIo();
          const faultySummary = await runGc(
            faultyStore,
            {
              allowEmptyPins: false,
              dryRun: false,
              graceHours: DEFAULT_GRACE_HOURS,
              nowMs: BASE_NOW_MS,
              retentionDays: DEFAULT_RETENTION_DAYS
            },
            faultyIo.io
          );

          assertEquals(faultySummary, cleanSummary);
          assertEquals(
            [...faultyStore.objects.keys()].toSorted(),
            [...cleanStore.objects.keys()].toSorted()
          );

          const putsBeforeSteady = faultyStore.putCount;
          await runGc(
            faultyStore,
            {
              allowEmptyPins: false,
              dryRun: false,
              graceHours: DEFAULT_GRACE_HOURS,
              nowMs: BASE_NOW_MS,
              retentionDays: DEFAULT_RETENTION_DAYS
            },
            faultyIo.io
          );
          assertEquals(faultyStore.putCount, putsBeforeSteady);
        }
      )
    );
  });

  test("persists index and tombstones on partial delete failure and converges on retry", async (): Promise<void> => {
    const fixture = buildFixtureEntries(BASE_NOW_MS);
    const failingStore = new MemoryObjectStore(BASE_NOW_MS, {
      permanentDeleteFailures: [`${fixture.deadHash}.narinfo`, fixture.maturedNar]
    });
    failingStore.seedAll(fixture.entries);
    const firstIo = createSilentIo();

    await assertRejects(
      async (): Promise<void> => {
        await runGc(
          failingStore,
          {
            allowEmptyPins: false,
            dryRun: false,
            graceHours: DEFAULT_GRACE_HOURS,
            nowMs: BASE_NOW_MS,
            retentionDays: DEFAULT_RETENTION_DAYS
          },
          firstIo.io
        );
      },
      Error,
      "GC deletion completed with 2 failure(s)"
    );

    const persistedIndex = failingStore.objects.get(INDEX_KEY)?.content ?? "";
    assertStringIncludes(persistedIndex, `${fixture.deadHash}.narinfo`);
    const persistedTombstones = failingStore.objects.get(TOMBSTONES_KEY)?.content ?? "";
    const originalMaturedIso = new Date(
      BASE_NOW_MS - MATURED_TOMBSTONE_HOURS * HOUR_MS
    ).toISOString();
    assertStringIncludes(persistedTombstones, originalMaturedIso);

    const recoveredStore = new MemoryObjectStore(BASE_NOW_MS);
    for (const [key, entry] of failingStore.objects) {
      recoveredStore.seed(key, entry.content, entry.lastModifiedMs, entry.eTag);
    }
    const secondIo = createSilentIo();
    const recoveredSummary = await runGc(
      recoveredStore,
      {
        allowEmptyPins: false,
        dryRun: false,
        graceHours: DEFAULT_GRACE_HOURS,
        nowMs: BASE_NOW_MS,
        retentionDays: DEFAULT_RETENTION_DAYS
      },
      secondIo.io
    );
    assertEquals(recoveredSummary.deadNarinfoCount, 1);
    assertEquals(recoveredSummary.deletedNarCount, 1);
    assertEquals(recoveredStore.objects.has(`${fixture.deadHash}.narinfo`), false);
    assertEquals(recoveredStore.objects.has(fixture.maturedNar), false);
  });

  test("self-heals corrupted index.json while failing closed on corrupted tombstones.json", async (): Promise<void> => {
    const corruptIndexFixture = buildFixtureEntries(BASE_NOW_MS, { corruptIndex: true });
    const corruptIndexStore = new MemoryObjectStore(BASE_NOW_MS);
    corruptIndexStore.seedAll(corruptIndexFixture.entries);
    const healIo = createSilentIo();
    const summary = await runGc(
      corruptIndexStore,
      {
        allowEmptyPins: false,
        dryRun: false,
        graceHours: DEFAULT_GRACE_HOURS,
        nowMs: BASE_NOW_MS,
        retentionDays: DEFAULT_RETENTION_DAYS
      },
      healIo.io
    );
    assertEquals(summary.liveNarinfoCount, 1);
    assertEquals(healIo.stderr.length > 0, true);

    const corruptTombstoneFixture = buildFixtureEntries(BASE_NOW_MS, { corruptTombstones: true });
    const corruptTombstoneStore = new MemoryObjectStore(BASE_NOW_MS);
    corruptTombstoneStore.seedAll(corruptTombstoneFixture.entries);
    const failIo = createSilentIo();
    await assertRejects(
      async (): Promise<void> => {
        await runGc(
          corruptTombstoneStore,
          {
            allowEmptyPins: false,
            dryRun: false,
            graceHours: DEFAULT_GRACE_HOURS,
            nowMs: BASE_NOW_MS,
            retentionDays: DEFAULT_RETENTION_DAYS
          },
          failIo.io
        );
      },
      Error,
      "Fail-closed abort"
    );
  });
});

describe("runPush and push-to-gc end-to-end protection", (): void => {
  test("selects packages deterministically, uses single GET for nix-cache-info, and protects pushed closure in GC", async (): Promise<void> => {
    assertEquals(selectPackagesToPublish(["b", "a", "b"], ["__ALL__"]), ["a", "b"]);
    assertEquals(selectPackagesToPublish(["b", "a"], ["c", "b", "b"]), ["b"]);

    const store = new MemoryObjectStore(BASE_NOW_MS);
    assertEquals(await ensureNixCacheInfo(store), true);
    assertEquals(store.existsCount, 0);
    assertEquals(store.getCount, 1);
    assertEquals(await ensureNixCacheInfo(store), false);
    assertEquals(store.objects.has(NIX_CACHE_INFO_KEY), true);

    const rootHash = makeHash(10);
    const depHash = makeHash(11);
    const rootPath = `/nix/store/${rootHash}-tool`;
    const depPath = `/nix/store/${depHash}-dep`;
    const runner = new FakeCommandRunner([
      {
        request: {
          command: [
            "nix",
            "eval",
            "--json",
            ".#packages.x86_64-linux",
            "--apply",
            "builtins.attrNames"
          ]
        },
        result: { code: 0, stderr: "", stdout: JSON.stringify(["tool", "other"]) }
      },
      {
        request: {
          command: [
            "nix",
            "build",
            "--no-link",
            "--print-out-paths",
            ".#packages.x86_64-linux.tool"
          ]
        },
        result: { code: 0, stderr: "", stdout: `${rootPath}\n` }
      },
      {
        request: { command: ["nix", "path-info", "-r", rootPath] },
        result: { code: 0, stderr: "", stdout: `${rootPath}\n${depPath}\n` }
      }
    ]);
    const pushIo = createSilentIo();

    const pushSummary = await runPush(
      {
        commandRunner: runner,
        copyClosure: async (
          request: Readonly<{ readonly rootPaths: readonly string[] }>
        ): Promise<void> => {
          await Promise.resolve();
          assertEquals(request.rootPaths, [rootPath]);
          store.seed(`${rootHash}.narinfo`, makeNarinfoText(rootHash, [depHash]), BASE_NOW_MS);
          store.seed(`nar/${rootHash}.nar.zst`, "root-nar", BASE_NOW_MS);
          store.seed(`${depHash}.narinfo`, makeNarinfoText(depHash), BASE_NOW_MS);
          store.seed(`nar/${depHash}.nar.zst`, "dep-nar", BASE_NOW_MS);
        },
        store,
        writeStdout: pushIo.io.writeStdout
      },
      {
        activatedChecksRaw: "tool",
        gitRev: "deadbeef",
        nowIso: new Date(BASE_NOW_MS).toISOString(),
        r2Config: {
          accessKeyId: "ak",
          bucket: "bucket",
          endpoint: "https://r2.example.com",
          secretAccessKey: "sk"
        },
        repoName: "coolheaded",
        signingKey: "cache.example.com-1:secret",
        system: "x86_64-linux"
      }
    );

    runner.assertExhausted();
    assertEquals(pushSummary.publishedPackages, ["tool"]);
    assertEquals(pushSummary.missingInR2, 2);

    const gcIo = createSilentIo();
    const gcSummary = await runGc(
      store,
      {
        allowEmptyPins: false,
        dryRun: false,
        graceHours: DEFAULT_GRACE_HOURS,
        nowMs: BASE_NOW_MS + OLD_AGE_DAYS * DAY_MS,
        retentionDays: DEFAULT_RETENTION_DAYS
      },
      gcIo.io
    );
    assertEquals(gcSummary.liveNarinfoCount, 2);
    assertEquals(gcSummary.deadNarinfoCount, 0);
    assertEquals(gcSummary.deletedNarCount, 0);
  });

  test("fails closed in runPush when root .narinfo is missing after copyClosure", async (): Promise<void> => {
    const store = new MemoryObjectStore(BASE_NOW_MS);
    const rootHash = makeHash(12);
    const rootPath = `/nix/store/${rootHash}-broken`;
    const runner = new FakeCommandRunner([
      {
        request: {
          command: [
            "nix",
            "eval",
            "--json",
            ".#packages.x86_64-linux",
            "--apply",
            "builtins.attrNames"
          ]
        },
        result: { code: 0, stderr: "", stdout: JSON.stringify(["broken"]) }
      },
      {
        request: {
          command: [
            "nix",
            "build",
            "--no-link",
            "--print-out-paths",
            ".#packages.x86_64-linux.broken"
          ]
        },
        result: { code: 0, stderr: "", stdout: `${rootPath}\n` }
      },
      {
        request: { command: ["nix", "path-info", "-r", rootPath] },
        result: { code: 0, stderr: "", stdout: `${rootPath}\n` }
      }
    ]);
    const pushIo = createSilentIo();

    await assertRejects(
      async (): Promise<void> => {
        await runPush(
          {
            commandRunner: runner,
            copyClosure: async (): Promise<void> => {
              await Promise.resolve();
            },
            store,
            writeStdout: pushIo.io.writeStdout
          },
          {
            activatedChecksRaw: "broken",
            gitRev: "deadbeef",
            nowIso: new Date(BASE_NOW_MS).toISOString(),
            r2Config: {
              accessKeyId: "ak",
              bucket: "bucket",
              endpoint: "https://r2.example.com",
              secretAccessKey: "sk"
            },
            repoName: "coolheaded",
            signingKey: "cache.example.com-1:secret",
            system: "x86_64-linux"
          }
        );
      },
      Error,
      "Post-upload verification failed"
    );
    runner.assertExhausted();
    assertEquals(store.objects.has(pinKeyFor("coolheaded", "x86_64-linux", "broken")), false);
  });
});
