import { assertAsyncProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { assertEquals, assertRejects, assertThrows } from "coolheadedTestSupport/assert.ts";
import { closureReferences, verifyAndPin } from "coolheadedCache/push.ts";
import fc from "fast-check";
import { runConcurrent } from "coolheadedCache/r2.ts";
import { test } from "bun:test";
import { unpublished } from "coolheadedCi/cache.ts";
import { withRetry } from "coolheadedCache/objectStore.ts";

const propertyName = "publication requires every edge and object before acknowledging any root";
const replay = defineReplayTarget("tests/pure/cache/push.test.ts", propertyName);
const system = "aarch64-linux";
const gitRev = "revision";

function hash(index: number): string {
  return index.toString().padStart(32, "0");
}

function path(index: number): string {
  return `/nix/store/${hash(index)}-item${index}`;
}

function dataKey(index: number): string {
  return `nar/${index}.nar.zst`;
}

function fixture(size: number): {
  closure: Record<string, readonly string[]>;
  objects: Map<string, string>;
  store: Parameters<typeof verifyAndPin>[0];
} {
  const objects = new Map<string, string>();
  const closure: Record<string, readonly string[]> = {};
  for (let index = 0; index < size; index += 1) {
    const next = (index + 1) % size;
    closure[path(index)] = [path(next)];
    objects.set(dataKey(index), "content");
    objects.set(
      `${hash(index)}.narinfo`,
      [
        `StorePath: ${path(index)}`,
        `References: ${hash(next)}-item${next}`,
        "FileSize: 7",
        `URL: ${dataKey(index)}`
      ].join("\n")
    );
  }
  const store = {
    readText: (key: string): Promise<string | null> => Promise.resolve(objects.get(key) ?? null),
    size: (key: string): Promise<number | null> =>
      Promise.resolve(objects.get(key)?.length ?? null),
    writeText: (key: string, value: string): Promise<void> => {
      objects.set(key, value);
      return Promise.resolve();
    }
  };
  return { closure, objects, store };
}

test(propertyName, async (): Promise<void> => {
  await assertAsyncProperty(
    replay,
    fc.asyncProperty(
      fc.integer({ max: 16, min: 1 }),
      fc.nat(),
      fc.constantFrom("data", "info", "edge", "identity", "wrongEdge", "wrongPath"),
      async (size: number, position: number, damage: string): Promise<void> => {
        const { closure, objects, store } = fixture(size);
        const outputs = { first: [path(0)], last: [path(size - 1)] };
        const publication = { gitRev, outputs, system };
        const index = position % size;
        const key = damage === "data" ? dataKey(index) : `${hash(index)}.narinfo`;
        const original = objects.get(key);
        if (original === undefined) {
          throw new Error("Invalid test fixture");
        }
        if (damage === "edge" || damage === "identity") {
          const field = damage === "edge" ? "References" : "StorePath";
          objects.set(key, original.replace(field, "Omitted"));
        } else if (damage === "wrongEdge") {
          objects.set(
            key,
            original.replace(/References: .+/u, `References: ${hash(size)}-unknown`)
          );
        } else if (damage === "wrongPath") {
          objects.set(key, original.replace(path(index), path(size)));
        } else {
          objects.delete(key);
        }
        await assertRejects(() => verifyAndPin(store, publication, closure), Error);
        assertEquals(
          [...objects.keys()].filter((name) => name.startsWith("_gc/")),
          []
        );
        objects.set(key, original);
        await verifyAndPin(store, publication, closure);
        assertEquals(await unpublished(system, outputs, store), []);
      }
    )
  );
});

test("repair targets only missing metadata and absent or truncated archives", async (): Promise<void> => {
  const { closure, objects, store } = fixture(4);
  const publication = { gitRev, outputs: { root: [path(0)] }, system };
  const original = new Map(objects);
  objects.delete(`${hash(1)}.narinfo`);
  objects.delete(dataKey(2));
  objects.set(dataKey(3), "short");
  const calls: (readonly string[])[] = [];
  await verifyAndPin(store, publication, closure, (paths) => {
    calls.push(paths);
    assertEquals(
      [...objects.keys()].some((key) => key.startsWith("_gc/")),
      false
    );
    for (const [key, value] of original) {
      objects.set(key, value);
    }
    return Promise.resolve();
  });
  assertEquals(calls, [[path(1), path(2), path(3)]]);
  assertEquals(await unpublished(system, publication.outputs, store), []);
});

test("repair runs once and rechecks even previously healthy paths before pinning", async (): Promise<void> => {
  const { closure, objects, store } = fixture(2);
  const publication = { gitRev, outputs: { root: [path(0)] }, system };
  objects.delete(dataKey(1));
  const calls: (readonly string[])[] = [];
  await assertRejects(
    () =>
      verifyAndPin(store, publication, closure, (paths) => {
        calls.push(paths);
        objects.set(dataKey(1), "content");
        objects.delete(dataKey(0));
        return Promise.resolve();
      }),
    Error,
    path(0)
  );
  assertEquals(calls, [[path(1)]]);
  assertEquals(
    [...objects.keys()].some((key) => key.startsWith("_gc/")),
    false
  );
});

test("closure decoding rejects missing or malformed reference sets", (): void => {
  assertThrows(() => closureReferences({ [path(0)]: {} }), TypeError);
  assertThrows(() => closureReferences({ [path(0)]: { references: [null] } }), TypeError);
  assertEquals(closureReferences({ [path(0)]: { references: [path(0)] } }), {
    [path(0)]: [path(0)]
  });
});

test("a failed cache worker drains its siblings and stops scheduling writes", async (): Promise<void> => {
  const blocked = Promise.withResolvers<undefined>();
  const started: number[] = [];
  const finished: number[] = [];
  const job = runConcurrent([0, 1, 2], 2, async (id: number): Promise<void> => {
    started.push(id);
    if (id === 0) {
      throw new Error("write interrupted");
    }
    await blocked.promise;
    finished.push(id);
  });
  const failure = assertRejects(() => job, Error, "write interrupted");
  const result = await Promise.race([failure, Bun.sleep(0)]);
  assertEquals(result === undefined, true);
  blocked.resolve();
  await failure;
  assertEquals(started, [0, 1]);
  assertEquals(finished, [1]);
});

const retryName =
  "transient R2 failures retry within a fixed budget and permanent failures stop immediately";

test(retryName, async (): Promise<void> => {
  await assertAsyncProperty(
    defineReplayTarget("tests/pure/cache/push.test.ts", retryName),
    fc.asyncProperty(
      fc.integer({ max: 7, min: 0 }),
      fc.constantFrom("SlowDown", "ECONNRESET", "ServiceUnavailable"),
      fc.constantFrom("AccessDenied", "NoSuchBucket", "NoSuchKey", "InvalidArgument", "success"),
      async (failures: number, code: string, outcome: string): Promise<void> => {
        const waits: number[] = [];
        let attempts = 0;
        async function job(): Promise<string> {
          return await withRetry(
            (): Promise<string> => {
              attempts += 1;
              const result = attempts <= failures ? code : outcome;
              return result === "success"
                ? Promise.resolve(result)
                : Promise.reject(Object.assign(new Error(result), { code: result }));
            },
            (delay: number): Promise<void> => {
              waits.push(delay);
              return Promise.resolve();
            }
          );
        }
        if (failures >= 5 || outcome !== "success") {
          await assertRejects(job, Error, failures >= 5 ? code : outcome);
        } else {
          assertEquals(await job(), "success");
        }
        assertEquals(attempts, Math.min(failures + 1, 5));
        assertEquals(waits.length, attempts - 1);
        for (const [index, delay] of waits.entries()) {
          const initialDelay = 300;
          const upper = initialDelay * 2 ** index;
          assertEquals(delay >= upper / 2 && delay <= upper, true);
        }
      }
    )
  );
});

test("a partial pin write leaves only the failed package pending", async (): Promise<void> => {
  const { closure, store } = fixture(2);
  const outputs = { first: [path(0)], last: [path(1)] };
  const publication = { gitRev, outputs, system };
  const interrupted = {
    ...store,
    writeText: (key: string, value: string): Promise<void> =>
      key.endsWith(".last.latest.json")
        ? Promise.reject(new Error("interrupted"))
        : store.writeText(key, value)
  };
  await assertRejects(() => verifyAndPin(interrupted, publication, closure), Error, "interrupted");
  assertEquals(await unpublished(system, outputs, store), ["last"]);
  await verifyAndPin(store, { ...publication, outputs: { last: outputs.last } }, closure);
  assertEquals(await unpublished(system, outputs, store), []);
});
