import { assertEquals, assertStrictEquals } from "coolheadedTestSupport/assert.ts";
import { assertProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import fc from "fast-check";
import { layout } from "coolheaded/repo/layout/model.ts";
import { layoutRun } from "coolheaded/repo/layout.ts";
import { test } from "bun:test";

test("Layout CLI skips non-main imports", async (): Promise<void> => {
  let executed = false;
  assertEquals(
    await layoutRun("file:///module.ts", "file:///test.ts", (): Promise<void> => {
      executed = true;
      return Promise.resolve();
    }),
    { kind: "skipped" }
  );
  assertEquals(executed, false);
});

test("Layout CLI reports successful conformance", async (): Promise<void> => {
  assertEquals(
    await layoutRun("file:///module.ts", "file:///module.ts", (): Promise<void> =>
      Promise.resolve()
    ),
    { kind: "passed" }
  );
});

for (const [name, failure, stderr] of [
  ["Error", new Error("failure sentinel"), "failure sentinel\n"],
  ["non-Error", { failure: true }, "[object Object]\n"]
] as const) {
  test(`Layout CLI preserves ${name} failure output`, async (): Promise<void> => {
    const outcome = await layoutRun("file:///module.ts", "file:///module.ts", (): Promise<void> => {
      const rejection = Promise.withResolvers<undefined>();
      rejection.reject(failure);
      return rejection.promise;
    });
    assertEquals(outcome, { exitCode: 1, kind: "failed", stderr });
    if (outcome.kind === "failed") {
      assertStrictEquals(outcome.exitCode, 1);
    }
  });
}

function leaves(directory: ReturnType<typeof layout>, prefix: string): string[] {
  const paths: string[] = [];
  for (const [key, entry] of Object.entries(directory)) {
    const path = `${prefix}${key}`;
    if (entry === true) {
      paths.push(path);
    } else {
      paths.push(...leaves(entry, `${path}/`));
    }
  }
  return paths;
}

const treeProperty = "layout preserves exactly the distinct paths in any insertion order";
test(treeProperty, (): void => {
  const segment = fc.constantFrom(
    "toString",
    "__proto__",
    "constructor",
    "lib",
    "中文",
    "a.b",
    "packages"
  );
  const path = fc
    .array(segment, { maxLength: 6 })
    .map((prefix: readonly string[]) => [...prefix, "file.ts"].join("/"));
  assertProperty(
    defineReplayTarget("tests/pure/repo/layoutCli.test.ts", treeProperty),
    fc.property(fc.array(path), (paths: readonly string[]): void => {
      const tree = layout(paths);
      assertEquals(tree, layout(paths.toReversed()));
      assertEquals(leaves(tree, "").toSorted(), [...new Set(paths)].toSorted());
    })
  );
});
