import type {
  GcPlanInput,
  NarinfoIndexEntry,
  PinRecord,
  R2ObjectInfo
} from "coolheadedCache/types.ts";
import { assertEquals, assertThrows } from "coolheadedTestSupport/assert.ts";
import { assertProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { describe, test } from "bun:test";
import { computeGcPlan } from "coolheadedCache/plan.ts";
import fc from "fast-check";

const FILE = "tests/pure/cache/plan.test.ts";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BASE_NOW_MS = Date.parse("2026-11-30T04:00:00.000Z");
const MAX_NODE_COUNT = 18;
const MAX_AGE_HOURS = 1000;
const MAX_GRACE_HOURS = 72;
const MAX_RETENTION_DAYS = 60;
const EXTRA_ORPHAN_MAX = 6;
const HASH_PADDING = 32;
const RADIX_BASE36 = 36;
const FUTURE_OFFSET_MAX_HOURS = 120;
const DEFAULT_SIZE_BYTES = 100;

interface RawGraphSeed {
  readonly extraOrphanAges: readonly number[];
  readonly graceHours: number;
  readonly narAges: readonly number[];
  readonly nodeAges: readonly number[];
  readonly pinCount: number;
  readonly retentionDays: number;
  readonly seedEdges: readonly (readonly number[])[];
  readonly tombstoneOffsets: readonly (number | undefined)[];
}

interface GeneratedGraph {
  readonly extraOrphanNars: readonly R2ObjectInfo[];
  readonly graceMs: number;
  readonly hashes: readonly string[];
  readonly narObjects: readonly R2ObjectInfo[];
  readonly narinfoIndex: Readonly<Record<string, NarinfoIndexEntry>>;
  readonly narinfoObjects: readonly R2ObjectInfo[];
  readonly nowMs: number;
  readonly pins: readonly PinRecord[];
  readonly previousTombstones: Readonly<Record<string, string>>;
  readonly retentionMs: number;
}

function makeHash(index: number): string {
  return index.toString(RADIX_BASE36).padStart(HASH_PADDING, "0");
}

function makeNarKey(index: number): string {
  return `nar/${makeHash(index)}.nar.zst`;
}

function makeOrphanNarKey(index: number): string {
  return `nar/orphan-${index}.nar.zst`;
}

function makeObject(key: string, lastModifiedMs: number): R2ObjectInfo {
  return {
    eTag: `"etag-${key}"`,
    key,
    lastModifiedMs,
    size: DEFAULT_SIZE_BYTES
  };
}

function makePin(rootHashes: readonly string[], id: number, nowMs: number): PinRecord {
  return {
    gitRev: "abcdef0",
    package: `pkg-${id}`,
    repo: "coolheaded",
    rootHashes,
    rootStorePaths: rootHashes.map((hash: string): string => `/nix/store/${hash}-pkg-${id}`),
    schemaVersion: 1,
    system: "x86_64-linux",
    updatedAt: new Date(nowMs - DAY_MS).toISOString()
  };
}

const ageHoursArbitrary = fc.integer({ max: MAX_AGE_HOURS, min: 0 });
const edgeTargetArbitrary = fc.integer({ max: MAX_NODE_COUNT - 1, min: 0 });
const edgeListArbitrary = fc.array(edgeTargetArbitrary, { maxLength: 4 });
const tombstoneOffsetArbitrary = fc.option(
  fc.integer({ max: MAX_AGE_HOURS, min: -FUTURE_OFFSET_MAX_HOURS }),
  { nil: undefined }
);

const graphArbitrary: fc.Arbitrary<GeneratedGraph> = fc
  .record({
    extraOrphanAges: fc.array(ageHoursArbitrary, { maxLength: EXTRA_ORPHAN_MAX, minLength: 0 }),
    graceHours: fc.integer({ max: MAX_GRACE_HOURS, min: 1 }),
    narAges: fc.array(ageHoursArbitrary, { maxLength: MAX_NODE_COUNT, minLength: 1 }),
    nodeAges: fc.array(ageHoursArbitrary, { maxLength: MAX_NODE_COUNT, minLength: 1 }),
    pinCount: fc.integer({ max: 4, min: 1 }),
    retentionDays: fc.integer({ max: MAX_RETENTION_DAYS, min: 0 }),
    seedEdges: fc.array(edgeListArbitrary, { maxLength: MAX_NODE_COUNT, minLength: 1 }),
    tombstoneOffsets: fc.array(tombstoneOffsetArbitrary, {
      maxLength: MAX_NODE_COUNT + EXTRA_ORPHAN_MAX,
      minLength: MAX_NODE_COUNT + EXTRA_ORPHAN_MAX
    })
  })
  .map((raw: RawGraphSeed): GeneratedGraph => {
    const nodeCount = raw.nodeAges.length;
    const nowMs = BASE_NOW_MS;
    const hashes = Array.from({ length: nodeCount }, (_unused: unknown, index: number): string =>
      makeHash(index)
    );
    const narinfoObjects: R2ObjectInfo[] = [];
    const narObjects: R2ObjectInfo[] = [];
    const narinfoIndex: Record<string, NarinfoIndexEntry> = {};

    for (let index = 0; index < nodeCount; index += 1) {
      const hash = hashes[index] ?? makeHash(index);
      const narinfoAgeHours = raw.nodeAges[index] ?? 0;
      const narAgeHours = raw.narAges[index % raw.narAges.length] ?? narinfoAgeHours;
      const key = `${hash}.narinfo`;
      const url = makeNarKey(index);
      narinfoObjects.push(makeObject(key, nowMs - narinfoAgeHours * HOUR_MS));
      narObjects.push(makeObject(url, nowMs - narAgeHours * HOUR_MS));

      const rawRefs = raw.seedEdges[index % raw.seedEdges.length] ?? [];
      const refSet = new Set<string>();
      for (const targetIndex of rawRefs) {
        const targetHash = hashes[targetIndex % nodeCount];
        if (targetHash !== undefined) {
          refSet.add(targetHash);
        }
      }
      narinfoIndex[key] = {
        eTag: `"etag-${key}"`,
        references: [...refSet],
        url
      };
    }

    const extraOrphanNars = raw.extraOrphanAges.map(
      (ageHours: number, index: number): R2ObjectInfo =>
        makeObject(makeOrphanNarKey(index), nowMs - ageHours * HOUR_MS)
    );
    const allNars = [...narObjects, ...extraOrphanNars];

    const pins: PinRecord[] = [];
    for (let pinIndex = 0; pinIndex < raw.pinCount; pinIndex += 1) {
      const rootHash = hashes[pinIndex % nodeCount] ?? makeHash(0);
      pins.push(makePin([rootHash], pinIndex, nowMs));
    }

    const previousTombstones: Record<string, string> = {};
    for (const [index, nar] of allNars.entries()) {
      const offsetHours = raw.tombstoneOffsets[index];
      if (offsetHours !== undefined) {
        previousTombstones[nar.key] = new Date(nowMs - offsetHours * HOUR_MS).toISOString();
      }
    }

    return {
      extraOrphanNars,
      graceMs: raw.graceHours * HOUR_MS,
      hashes,
      narObjects: allNars,
      narinfoIndex,
      narinfoObjects,
      nowMs,
      pins,
      previousTombstones,
      retentionMs: raw.retentionDays * DAY_MS
    };
  });

function toPlanInput(graph: GeneratedGraph): GcPlanInput {
  return {
    allowEmptyPins: false,
    graceMs: graph.graceMs,
    narObjects: graph.narObjects,
    narinfoIndex: graph.narinfoIndex,
    narinfoObjects: graph.narinfoObjects,
    nowMs: graph.nowMs,
    pins: graph.pins,
    previousTombstones: graph.previousTombstones,
    retentionMs: graph.retentionMs
  };
}

function reachableHashes(graph: GeneratedGraph): ReadonlySet<string> {
  const present = new Set(graph.hashes);
  const visited = new Set<string>();
  const stack: string[] = [];

  for (const pin of graph.pins) {
    for (const rootHash of pin.rootHashes) {
      if (!visited.has(rootHash)) {
        visited.add(rootHash);
        stack.push(rootHash);
      }
    }
  }
  const retentionCutoff = graph.nowMs - graph.retentionMs;
  for (const [index, obj] of graph.narinfoObjects.entries()) {
    const hash = graph.hashes[index];
    if (hash !== undefined && obj.lastModifiedMs >= retentionCutoff && !visited.has(hash)) {
      visited.add(hash);
      stack.push(hash);
    }
  }

  while (stack.length > 0) {
    const current = stack.pop();
    const entry = current === undefined ? undefined : graph.narinfoIndex[`${current}.narinfo`];
    if (entry !== undefined) {
      for (const refHash of entry.references) {
        if (present.has(refHash) && !visited.has(refHash)) {
          visited.add(refHash);
          stack.push(refHash);
        }
      }
    }
  }
  return visited;
}

describe("computeGcPlan reachability and convergence properties", (): void => {
  const reachabilityName =
    "never deletes reachable narinfos/NARs or upload-grace NARs and partitions all objects cleanly";
  test(reachabilityName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, reachabilityName),
      fc.property(graphArbitrary, (graph: GeneratedGraph): void => {
        const plan = computeGcPlan(toPlanInput(graph));
        const expectedLive = reachableHashes(graph);
        const deadNarinfoSet = new Set(plan.deadNarinfoKeys);
        const deletedNarSet = new Set(plan.narsToDelete);
        const tombstonedNarSet = new Set(Object.keys(plan.nextTombstones));

        assertEquals(plan.liveNarinfoCount, expectedLive.size);
        assertEquals(
          plan.liveNarinfoCount + plan.deadNarinfoKeys.length,
          graph.narinfoObjects.length
        );
        assertEquals(plan.tombstonedNarCount, tombstonedNarSet.size);

        for (const liveHash of expectedLive) {
          const narinfoKey = `${liveHash}.narinfo`;
          assertEquals(deadNarinfoSet.has(narinfoKey), false);
          const entry = graph.narinfoIndex[narinfoKey];
          if (entry !== undefined) {
            assertEquals(deletedNarSet.has(entry.url), false);
            assertEquals(tombstonedNarSet.has(entry.url), false);
          }
        }

        const graceCutoff = graph.nowMs - graph.graceMs;
        for (const nar of graph.narObjects) {
          const inDelete = deletedNarSet.has(nar.key);
          const inTombstone = tombstonedNarSet.has(nar.key);
          assertEquals(inDelete && inTombstone, false);
          if (nar.lastModifiedMs >= graceCutoff) {
            assertEquals(inDelete, false);
            assertEquals(inTombstone, false);
          }
        }
      })
    );
  });

  const convergenceName =
    "converges monotonically after deletions and is idempotent on steady state";
  test(convergenceName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, convergenceName),
      fc.property(graphArbitrary, (graph: GeneratedGraph): void => {
        const firstPlan = computeGcPlan(toPlanInput(graph));
        const deadNarinfoSet = new Set(firstPlan.deadNarinfoKeys);
        const deletedNarSet = new Set(firstPlan.narsToDelete);

        const remainingNarinfos = graph.narinfoObjects.filter(
          (obj: R2ObjectInfo): boolean => !deadNarinfoSet.has(obj.key)
        );
        const remainingNars = graph.narObjects.filter(
          (obj: R2ObjectInfo): boolean => !deletedNarSet.has(obj.key)
        );
        const remainingIndex: Record<string, NarinfoIndexEntry> = {};
        for (const [key, entry] of Object.entries(graph.narinfoIndex)) {
          if (!deadNarinfoSet.has(key)) {
            remainingIndex[key] = entry;
          }
        }

        const secondPlan = computeGcPlan({
          allowEmptyPins: false,
          graceMs: graph.graceMs,
          narObjects: remainingNars,
          narinfoIndex: remainingIndex,
          narinfoObjects: remainingNarinfos,
          nowMs: graph.nowMs,
          pins: graph.pins,
          previousTombstones: firstPlan.nextTombstones,
          retentionMs: graph.retentionMs
        });

        assertEquals(secondPlan.deadNarinfoKeys, []);
        assertEquals(secondPlan.narsToDelete, []);
        assertEquals(secondPlan.nextTombstones, firstPlan.nextTombstones);
        assertEquals(secondPlan.liveNarinfoCount, firstPlan.liveNarinfoCount);
      })
    );
  });
});

describe("computeGcPlan clock rollback and fail-closed guards", (): void => {
  const clockRollbackName =
    "clamps future tombstone timestamps to nowMs instead of freezing forever";
  test(clockRollbackName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, clockRollbackName),
      fc.property(
        fc.integer({ max: FUTURE_OFFSET_MAX_HOURS, min: 1 }),
        fc.integer({ max: MAX_GRACE_HOURS, min: 1 }),
        (futureHours: number, graceHours: number): void => {
          const pinHash = makeHash(0);
          const orphanKey = makeOrphanNarKey(0);
          const nowMs = BASE_NOW_MS;
          const graceMs = graceHours * HOUR_MS;
          const futureIso = new Date(nowMs + futureHours * HOUR_MS).toISOString();

          const plan = computeGcPlan({
            allowEmptyPins: false,
            graceMs,
            narObjects: [
              makeObject(makeNarKey(0), nowMs - MAX_AGE_HOURS * HOUR_MS),
              makeObject(orphanKey, nowMs - MAX_AGE_HOURS * HOUR_MS)
            ],
            narinfoIndex: {
              [`${pinHash}.narinfo`]: {
                eTag: '"1"',
                references: [],
                url: makeNarKey(0)
              }
            },
            narinfoObjects: [makeObject(`${pinHash}.narinfo`, nowMs - MAX_AGE_HOURS * HOUR_MS)],
            nowMs,
            pins: [makePin([pinHash], 0, nowMs)],
            previousTombstones: { [orphanKey]: futureIso },
            retentionMs: DAY_MS
          });

          assertEquals(plan.narsToDelete, []);
          assertEquals(plan.nextTombstones[orphanKey], new Date(nowMs).toISOString());

          const afterGrace = computeGcPlan({
            allowEmptyPins: false,
            graceMs,
            narObjects: [
              makeObject(makeNarKey(0), nowMs - MAX_AGE_HOURS * HOUR_MS),
              makeObject(orphanKey, nowMs - MAX_AGE_HOURS * HOUR_MS)
            ],
            narinfoIndex: {
              [`${pinHash}.narinfo`]: {
                eTag: '"1"',
                references: [],
                url: makeNarKey(0)
              }
            },
            narinfoObjects: [makeObject(`${pinHash}.narinfo`, nowMs - MAX_AGE_HOURS * HOUR_MS)],
            nowMs: nowMs + graceMs,
            pins: [makePin([pinHash], 0, nowMs)],
            previousTombstones: plan.nextTombstones,
            retentionMs: DAY_MS
          });

          assertEquals(afterGrace.narsToDelete, [orphanKey]);
        }
      )
    );
  });

  const failClosedName = "aborts fail-closed on empty pins, missing pinned roots, or empty URLs";
  test(failClosedName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, failClosedName),
      fc.property(graphArbitrary, (graph: GeneratedGraph): void => {
        assertThrows(
          (): void => {
            computeGcPlan({ ...toPlanInput(graph), allowEmptyPins: false, pins: [] });
          },
          Error,
          "Fail-closed abort"
        );

        const [firstPin] = graph.pins;
        const firstRoot = firstPin?.rootHashes[0];
        if (firstRoot !== undefined) {
          const withoutRoot = graph.narinfoObjects.filter(
            (obj: R2ObjectInfo): boolean => obj.key !== `${firstRoot}.narinfo`
          );
          assertThrows(
            (): void => {
              computeGcPlan({ ...toPlanInput(graph), narinfoObjects: withoutRoot });
            },
            Error,
            "Fail-closed abort"
          );

          const emptyUrlIndex: Record<string, NarinfoIndexEntry> = { ...graph.narinfoIndex };
          const existing = emptyUrlIndex[`${firstRoot}.narinfo`];
          if (existing !== undefined) {
            emptyUrlIndex[`${firstRoot}.narinfo`] = { ...existing, url: "" };
            assertThrows(
              (): void => {
                computeGcPlan({ ...toPlanInput(graph), narinfoIndex: emptyUrlIndex });
              },
              Error,
              "Fail-closed abort"
            );
          }
        }
      })
    );
  });
});
