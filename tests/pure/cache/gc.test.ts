import type {
  GcPlanInput,
  NarinfoIndexEntry,
  ObjectStore,
  PinRecord,
  R2ObjectInfo
} from "coolheadedCache/types.ts";
import { array, asyncProperty, constant, constantFrom, integer, property, tuple } from "fast-check";
import {
  assertAsyncProperty,
  assertProperty,
  defineReplayTarget
} from "coolheadedTestSupport/fastCheck.ts";
import { describe, expect, test } from "bun:test";
import { extractStoreHash, parseNarinfo } from "coolheadedCache/r2.ts";
import { assertRejects } from "coolheadedTestSupport/assert.ts";
import { computeGcPlan } from "coolheadedCache/plan.ts";
import { runGc } from "coolheadedCache/gc.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BYTE_SIZE = 100;
const DAY_21 = 21;
const DAY_30 = 30;
const DAY_40 = 40;
const DAY_90 = 90;
const AGE_25_HOURS = 25;
const DEFAULT_AGE_DAYS = 30;
const NOW = Date.parse("2026-11-30T04:00:00Z");
const HASHES = [
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "cccccccccccccccccccccccccccccccc",
  "dddddddddddddddddddddddddddddddd",
  "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  "ffffffffffffffffffffffffffffffff"
];
const GRAPH_PROPERTY_TARGET = defineReplayTarget(
  "tests/pure/cache/gc.test.ts",
  "computeGcPlan matches an independent graph reachability model for generated closures"
);
const MUTATION_PROPERTY_TARGET = defineReplayTarget(
  "tests/pure/cache/gc.test.ts",
  "computeGcPlan rejects removed and mutated transitive closure data"
);

function hashAt(index: number): string {
  const hash = HASHES[index];
  if (hash === undefined) {
    throw new RangeError(`Missing fixture hash at index ${index}`);
  }
  return hash;
}

function object(key: string, lastModifiedMs = NOW - DEFAULT_AGE_DAYS * DAY_MS): R2ObjectInfo {
  return { eTag: `etag-${key}`, key, lastModifiedMs, size: BYTE_SIZE };
}

function pin(rootHashes: readonly string[] = [hashAt(0)]): PinRecord {
  return {
    closureVerified: false,
    gitRev: "f7b8fc1",
    package: "harmonyOs-sans",
    repo: "coolheaded",
    rootHashes: [...rootHashes],
    rootStorePaths: rootHashes.map((hash: string) => `/nix/store/${hash}-pkg`),
    schemaVersion: 1,
    system: "aarch64-darwin",
    updatedAt: new Date(NOW - DAY_90 * DAY_MS).toISOString()
  };
}

function entry(url: string, references: readonly string[] = []): NarinfoIndexEntry {
  return { eTag: "etag", references: [...references], url };
}

function baseInput(overrides: Readonly<Partial<GcPlanInput>> = {}): GcPlanInput {
  return {
    allowEmptyPins: false,
    graceMs: 24 * HOUR_MS,
    narObjects: [],
    narinfoIndex: {},
    narinfoObjects: [],
    nowMs: NOW,
    pins: [],
    previousTombstones: {},
    retentionMs: DAY_21 * DAY_MS,
    ...overrides
  };
}

function makeGraph(edges: readonly (readonly number[])[], roots: readonly number[]): GcPlanInput {
  const narinfoObjects = Array.from(edges.keys(), (position: number) =>
    object(`${hashAt(position)}.narinfo`)
  );
  const narObjects = Array.from(edges.keys(), (position: number) =>
    object(`nar/${hashAt(position)}.nar.zst`)
  );
  const narinfoIndex: Record<string, NarinfoIndexEntry> = {};
  for (const [position, references] of edges.entries()) {
    const hash = hashAt(position);
    narinfoIndex[`${hash}.narinfo`] = entry(
      `nar/${hash}.nar.zst`,
      references.map((reference: number) => hashAt(reference))
    );
  }
  return baseInput({
    narObjects,
    narinfoIndex,
    narinfoObjects,
    pins: roots.length > 0 ? [pin(roots.map((root: number) => hashAt(root)))] : [],
    retentionMs: 1
  });
}

function independentlyReachable(
  edges: readonly (readonly number[])[],
  roots: readonly number[]
): Set<number> {
  const reached = new Set<number>();
  const pending = [...roots];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node !== undefined && !reached.has(node)) {
      reached.add(node);
      for (const child of edges[node] ?? []) {
        pending.push(child);
      }
    }
  }
  return reached;
}

type GraphCase = readonly [edges: readonly (readonly number[])[], roots: readonly number[]];

function verifyGraph([edges, roots]: GraphCase): void {
  const expected = independentlyReachable(edges, roots);
  const graph = makeGraph(edges, roots);
  const result = computeGcPlan(graph);
  const deadInfo = HASHES.slice(0, edges.length)
    .filter((_hash, position) => !expected.has(position))
    .map((hash: string) => `${hash}.narinfo`)
    .toSorted();
  const deadNars = HASHES.slice(0, edges.length)
    .filter((_hash, position) => !expected.has(position))
    .map((hash: string) => `nar/${hash}.nar.zst`)
    .toSorted();
  expect(result.liveNarinfoCount).toBe(expected.size);
  expect(result.deadNarinfoKeys).toEqual(deadInfo);
  expect(Object.keys(result.nextTombstones).toSorted()).toEqual(deadNars);
  const marked = { ...graph, previousTombstones: result.nextTombstones };
  const deadline = graph.nowMs + graph.graceMs;
  expect(computeGcPlan({ ...marked, nowMs: deadline - 1 }).narsToDelete).toEqual([]);
  expect(computeGcPlan({ ...marked, nowMs: deadline }).narsToDelete).toEqual(deadNars);
  const repinned = computeGcPlan({
    ...marked,
    nowMs: deadline,
    pins: [pin(HASHES.slice(0, edges.length))]
  });
  expect(repinned.narsToDelete).toEqual([]);
  expect(repinned.nextTombstones).toEqual({});
  const released = computeGcPlan({
    ...graph,
    nowMs: deadline + 1,
    previousTombstones: repinned.nextTombstones
  });
  expect(released.narsToDelete).toEqual([]);
  expect(Object.keys(released.nextTombstones).toSorted()).toEqual(deadNars);
}

function verifyMissingAndMutation([size, missingIndex]: readonly [number, number]): void {
  const edges = Array.from({ length: size }, (_unused, position) =>
    position + 1 < size ? [position + 1] : []
  );
  const input = makeGraph(edges, [0]);
  const narinfoObjects = input.narinfoObjects.filter(
    (item) => item.key !== `${hashAt(missingIndex)}.narinfo`
  );
  expect(() => computeGcPlan({ ...input, narinfoObjects })).toThrow(hashAt(missingIndex));
  const rootKey = `${hashAt(0)}.narinfo`;
  const rootEntry = input.narinfoIndex[rootKey];
  if (rootEntry === undefined) {
    throw new TypeError(`Missing generated root index entry ${rootKey}`);
  }
  const foreignHash = "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
  const mutatedIndex = {
    ...input.narinfoIndex,
    [rootKey]: { ...rootEntry, references: [...rootEntry.references, foreignHash] }
  };
  expect(() => computeGcPlan({ ...input, narinfoIndex: mutatedIndex })).toThrow(foreignHash);
}

describe("narinfo parsing", () => {
  test("parses references and extracts a store hash", () => {
    const parsed = parseNarinfo(
      [
        `StorePath: /nix/store/${HASHES[0]}-pkg`,
        "URL: nar/root.nar.zst",
        "Compression: zstd",
        `References: ${HASHES[1]}-dep ${HASHES[2]}-glibc`
      ].join("\n")
    );
    expect(parsed.references.join(",")).toBe(`${hashAt(1)},${hashAt(2)}`);
    expect(parsed.url).toBe("nar/root.nar.zst");
    expect(extractStoreHash(`/nix/store/${hashAt(0)}-pkg`)).toBe(hashAt(0));
  });
});

describe("computeGcPlan", () => {
  test("protects old pin closure and recent history, then tombstones old unreferenced NARs", () => {
    const root = hashAt(0);
    const dependency = hashAt(1);
    const recent = hashAt(2);
    const recentDependency = hashAt(3);
    const expired = hashAt(4);
    const narinfoObjects = [
      object(`${root}.narinfo`, NOW - DAY_90 * DAY_MS),
      object(`${dependency}.narinfo`, NOW - DAY_90 * DAY_MS),
      object(`${recent}.narinfo`, NOW - 10 * DAY_MS),
      object(`${recentDependency}.narinfo`, NOW - DAY_40 * DAY_MS),
      object(`${expired}.narinfo`, NOW - DAY_30 * DAY_MS)
    ];
    const narObjects = [
      object("nar/pin.nar.zst", NOW - DAY_90 * DAY_MS),
      object("nar/dep.nar.zst", NOW - DAY_90 * DAY_MS),
      object("nar/recent.nar.zst", NOW - 10 * DAY_MS),
      object("nar/recent-dep.nar.zst", NOW - DAY_40 * DAY_MS),
      object("nar/expired.nar.zst", NOW - DAY_30 * DAY_MS),
      object("nar/inflight.nar.zst", NOW - 2 * HOUR_MS)
    ];
    const narinfoIndex = {
      [`${root}.narinfo`]: entry("nar/pin.nar.zst", [dependency]),
      [`${dependency}.narinfo`]: entry("nar/dep.nar.zst"),
      [`${recent}.narinfo`]: entry("nar/recent.nar.zst", [recentDependency]),
      [`${recentDependency}.narinfo`]: entry("nar/recent-dep.nar.zst"),
      [`${expired}.narinfo`]: entry("nar/expired.nar.zst")
    };
    const plan = computeGcPlan(
      baseInput({
        narObjects,
        narinfoIndex,
        narinfoObjects,
        pins: [pin([root])],
        previousTombstones: {
          "nar/expired.nar.zst": new Date(NOW - AGE_25_HOURS * HOUR_MS).toISOString()
        }
      })
    );
    expect(plan.deadNarinfoKeys).toEqual([`${expired}.narinfo`]);
    expect(plan.liveNarinfoCount).toBe(4);
    expect(plan.narsToDelete).toEqual(["nar/expired.nar.zst"]);
    expect(plan.nextTombstones).toEqual({});
  });

  test("matches an independent graph reachability model for generated closures", () => {
    const graphArbitrary = integer({ max: HASHES.length, min: 1 }).chain((size: number) => {
      const nodeIndex = integer({ max: size - 1, min: 0 });
      const graph = array(array(nodeIndex, { maxLength: size }), {
        maxLength: size,
        minLength: size
      });
      const roots = array(nodeIndex, { maxLength: size, minLength: 1 });
      return tuple(graph, roots);
    });
    assertProperty(GRAPH_PROPERTY_TARGET, property(graphArbitrary, verifyGraph));
  });

  test("rejects removed and mutated transitive closure data", () => {
    const mutationArbitrary = integer({ max: HASHES.length, min: 1 }).chain((size: number) =>
      tuple(constant(size), integer({ max: size - 1, min: 0 }))
    );
    assertProperty(MUTATION_PROPERTY_TARGET, property(mutationArbitrary, verifyMissingAndMutation));
  });

  test("fails closed for each missing root, transitive narinfo, or referenced NAR object", () => {
    const root = hashAt(0);
    const child = hashAt(1);
    const input = makeGraph([[1], []], [0]);
    expect(() =>
      computeGcPlan({ ...input, narinfoObjects: input.narinfoObjects.slice(1) })
    ).toThrow(/pinned root/u);
    expect(() =>
      computeGcPlan({ ...input, narinfoObjects: input.narinfoObjects.slice(0, 1) })
    ).toThrow(/referenced \.narinfo/u);
    expect(() =>
      computeGcPlan({
        ...input,
        narObjects: input.narObjects.filter((item) => item.key !== `nar/${child}.nar.zst`)
      })
    ).toThrow(/NAR object .* is missing/u);
    expect(() =>
      computeGcPlan({
        ...input,
        narinfoIndex: { [`${root}.narinfo`]: entry(`nar/${root}.nar.zst`, [child]) }
      })
    ).toThrow(/missing parsed index entry/u);
  });

  test("preserves shared NAR objects and validates empty-pin behavior", () => {
    const first = hashAt(0);
    const second = hashAt(1);
    const shared = "nar/shared.nar.zst";
    const narinfoObjects = [object(`${first}.narinfo`), object(`${second}.narinfo`)];
    const index = {
      [`${first}.narinfo`]: entry(shared),
      [`${second}.narinfo`]: entry(shared)
    };
    const sharedPlan = computeGcPlan(
      baseInput({
        narObjects: [object(shared)],
        narinfoIndex: index,
        narinfoObjects,
        pins: [pin([first, second])]
      })
    );
    expect(sharedPlan.liveNarCount).toBe(1);
    expect(sharedPlan.nextTombstones).toEqual({});
    expect(() => computeGcPlan(baseInput({ narObjects: [object("nar/orphan.nar.zst")] }))).toThrow(
      /0 pin files/u
    );
    expect(computeGcPlan(baseInput()).liveNarCount).toBe(0);
  });

  test("honors inclusive retention and grace boundaries and clamps future tombstones", () => {
    const hash = hashAt(0);
    const narinfo = object(`${hash}.narinfo`, NOW - DAY_MS);
    const nar = object("nar/at-grace.nar.zst", NOW - HOUR_MS);
    const exact = computeGcPlan(
      baseInput({
        allowEmptyPins: true,
        graceMs: HOUR_MS,
        narObjects: [nar],
        narinfoIndex: { [`${hash}.narinfo`]: entry(nar.key) },
        narinfoObjects: [narinfo],
        retentionMs: DAY_MS
      })
    );
    expect(exact.liveNarinfoCount).toBe(1);
    expect(exact.liveNarCount).toBe(1);
    const futureTombstone = computeGcPlan(
      baseInput({
        allowEmptyPins: true,
        graceMs: HOUR_MS,
        narObjects: [object("nar/future.nar.zst", NOW - 2 * HOUR_MS)],
        previousTombstones: { "nar/future.nar.zst": new Date(NOW + HOUR_MS).toISOString() }
      })
    );
    expect(futureTombstone.nextTombstones["nar/future.nar.zst"]).toBe(new Date(NOW).toISOString());
  });
});

const recovery = "GC dry runs are read-only and a failed deletion or checkpoint can be retried";
test(recovery, async (): Promise<void> => {
  await assertAsyncProperty(
    defineReplayTarget("tests/pure/cache/gc.test.ts", recovery),
    asyncProperty(
      integer({ max: HASHES.length - 1, min: 1 }),
      constantFrom("metadata", "archive", "index", "tombstones"),
      async (size: number, failure: string): Promise<void> => {
        const options = { allowEmptyPins: false, dryRun: false, graceHours: 1, retentionDays: 1 };
        const index = "_gc/index.json";
        const marks = "_gc/tombstones.json";
        const shared = "nar/shared";
        const orphan = "nar/orphan";
        const objects = new Map([
          ["_gc/pins/coolheaded.aarch64-darwin.harmonyOs-sans.latest.json", JSON.stringify(pin())],
          [shared, "shared"],
          [orphan, "old"],
          [marks, JSON.stringify({ [orphan]: new Date(NOW - HOUR_MS).toISOString() })]
        ]);
        for (const hash of HASHES.slice(0, size + 1)) {
          objects.set(
            `${hash}.narinfo`,
            `StorePath: /nix/store/${hash}-pkg\nURL: ${shared}\nReferences:\n`
          );
        }
        const failAt: Readonly<Record<string, string>> = {
          archive: orphan,
          index,
          metadata: `${hashAt(size)}.narinfo`,
          tombstones: marks
        };
        const writes: string[] = [];
        let interrupted = true;
        function mutate(key: string, value?: string): void {
          writes.push(key);
          if (interrupted && key === failAt[failure]) {
            throw new Error("interrupted");
          }
          if (value === undefined) {
            objects.delete(key);
          } else {
            objects.set(key, value);
          }
        }
        const store: ObjectStore = {
          delete: (key: string) => {
            mutate(key);
            return Promise.resolve();
          },
          exists: (key: string) => Promise.resolve(objects.has(key)),
          list: () => Promise.resolve(Array.from(objects.keys(), (key) => object(key))),
          readText: (key: string) => Promise.resolve(objects.get(key) ?? null),
          writeText: (key: string, value: string) => {
            mutate(key, value);
            return Promise.resolve();
          }
        };
        const dry = await runGc(store, { ...options, dryRun: true }, NOW);
        expect(dry["plannedNarDeletionCount"]).toBe(1);
        expect(dry["deletedNarCount"]).toBe(0);
        expect(writes).toEqual([]);
        await assertRejects(() => runGc(store, options, NOW), Error, "interrupted");
        if (failure === "metadata") {
          expect(writes).not.toContain(orphan);
        }
        interrupted = false;
        await runGc(store, options, NOW);
        expect([...objects.keys()].filter((key) => key.endsWith(".narinfo"))).toEqual([
          `${hashAt(0)}.narinfo`
        ]);
        expect(objects.has(shared)).toBe(true);
        expect(objects.has(orphan)).toBe(false);
        writes.length = 0;
        await runGc(store, options, NOW);
        expect(writes).toEqual([]);
        expect(objects.get(marks)?.trim()).toBe("{}");
        expect(JSON.parse(objects.get(index) ?? "null")).toEqual({
          [`${hashAt(0)}.narinfo`]: {
            eTag: `etag-${hashAt(0)}.narinfo`,
            references: [],
            url: shared
          }
        });
      }
    )
  );
});
