import {
  assertAsyncProperty,
  assertProperty,
  defineReplayTarget
} from "coolheadedTestSupport/fastCheck.ts";
import { assertEquals, assertRejects, assertThrows } from "coolheadedTestSupport/assert.ts";
import { SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { checkMatrix } from "coolheadedCi/impact.ts";
import fc from "fast-check";
import { test } from "bun:test";
import { unpublished } from "coolheadedCi/cache.ts";

const revisionLength = 40;
const file = "tests/pure/ci/cache.test.ts";
const system = "aarch64-linux";
const missing =
  "cache planning converges after skipped revisions, partial publication and rollback";

function receipt(name: string, generation: number, verified = true): string {
  const hash = generation.toString().padStart(32, "0");
  return JSON.stringify({
    ...(verified ? { closureVerified: true } : {}),
    gitRev: "a".repeat(revisionLength),
    package: name,
    repo: "coolheaded",
    rootHashes: [hash],
    rootStorePaths: [`/nix/store/${hash}-${name}`],
    schemaVersion: 1,
    system,
    updatedAt: "2026-01-01T00:00:00Z"
  });
}

test(missing, async (): Promise<void> => {
  // The oracle records only acknowledged writes, never the last attempted revision.
  const steps = fc.array(
    fc.record({
      generation: fc.integer({ max: 3, min: 0 }),
      index: fc.integer({ max: 4, min: 0 }),
      success: fc.boolean()
    })
  );
  await assertAsyncProperty(
    defineReplayTarget(file, missing),
    fc.asyncProperty(
      steps,
      async (
        history: readonly Readonly<{ generation: number; index: number; success: boolean }>[]
      ): Promise<void> => {
        const desired = new Map<string, number>();
        const accepted = new Map<string, number>();
        const pins = new Map<string, string>();
        for (const { generation, index, success } of history) {
          const name = `pkg${index}`;
          desired.set(name, generation);
          if (success) {
            accepted.set(name, generation);
            pins.set(
              `_gc/pins/coolheaded.${system}.${name}.latest.json`,
              receipt(name, generation)
            );
          }
        }
        const store = {
          readText: (key: string): Promise<string | null> => Promise.resolve(pins.get(key) ?? null)
        };
        const roots = Object.fromEntries(
          [...desired].map(([name, generation]: readonly [string, number]) => [
            name,
            [`/nix/store/${generation.toString().padStart(32, "0")}-${name}`]
          ])
        );
        const expected = [...desired.keys()]
          .filter((name) => desired.get(name) !== accepted.get(name))
          .toSorted();
        const pending = await unpublished(system, roots, store);
        assertEquals(pending, expected);
        for (const name of pending) {
          const generation = desired.get(name);
          if (generation === undefined) {
            throw new Error("Unexpected package");
          }
          pins.set(`_gc/pins/coolheaded.${system}.${name}.latest.json`, receipt(name, generation));
        }
        assertEquals(await unpublished(system, roots, store), []);
      }
    )
  );
});

const partition = "the CI and cache matrix partitions requested checks without loss or duplication";
test(partition, (): void => {
  const subset = fc.subarray(["a", "b", "c"]);
  const perSystem = fc.array(subset, {
    maxLength: SYSTEM_TARGETS.length,
    minLength: SYSTEM_TARGETS.length
  });
  assertProperty(
    defineReplayTarget(file, partition),
    fc.property(
      perSystem,
      subset,
      (sets: readonly (readonly string[])[], requested: readonly string[]): void => {
        const targets = Object.fromEntries(
          SYSTEM_TARGETS.map(({ system: key }, index) => [key, sets[index] ?? []])
        );
        if (requested.some((name) => !sets.flat().includes(name))) {
          assertThrows(() => checkMatrix(targets, requested), Error, "Unknown checks");
          return;
        }
        const actual = checkMatrix(targets, requested).flatMap((lane) =>
          lane.checks.split(" ").map((name) => [lane.system, name])
        );
        const expected = SYSTEM_TARGETS.flatMap(({ system: key }, index) =>
          (sets[index] ?? [])
            .filter((name) => requested.length === 0 || requested.includes(name))
            .map((name) => [key, name])
        );
        assertEquals(actual, expected);
      }
    )
  );
});

test("a misplaced receipt cannot acknowledge another package", async (): Promise<void> => {
  await assertRejects(
    () =>
      unpublished(
        system,
        { pkg: ["path"] },
        {
          readText: (): Promise<string> => Promise.resolve(receipt("other", 0))
        }
      ),
    Error,
    "Mismatched pin identity"
  );
});

test("a pinned root alone cannot acknowledge verification of its full closure", async (): Promise<void> => {
  const root = `/nix/store/${"0".repeat(32)}-pkg`;
  const store = { readText: (): Promise<string> => Promise.resolve(receipt("pkg", 0, false)) };
  assertEquals(await unpublished(system, { pkg: [root] }, store), ["pkg"]);
});
