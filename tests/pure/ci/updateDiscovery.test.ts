import { NIX_EXPR, discoverPackage, packageUpdates } from "coolheadedCi/update/discover/package.ts";
import { assertEquals, assertInstanceOf, assertThrows } from "coolheadedTestSupport/assert.ts";
import { assertProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { discoverUpdateLanes, updateLanes } from "coolheadedCi/update/discover.ts";
import { flakeInputRevision, flakeInputUpdates } from "coolheadedCi/update/discover/flakeInput.ts";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import fc from "fast-check";
import { test } from "bun:test";

const LOCK = {
  nodes: {
    alpha: { locked: { rev: "1234567890" } },
    beta: { locked: {} },
    root: { inputs: { alpha: "alpha", beta: "beta", missing: "missing" } }
  }
};
const INPUT_NAMES = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/u), { maxLength: 24 });

function lockWithInputs(names: readonly string[]): Readonly<Record<string, unknown>> {
  const inputs = Object.fromEntries(names.map((name: string) => [name, name]));
  const nodes = Object.fromEntries(names.map((name: string) => [name, { locked: { rev: name } }]));
  return { nodes: { ...nodes, root: { inputs } } };
}

test("flake input discovery validates filters and locked revisions", (): void => {
  assertEquals(flakeInputUpdates(LOCK, null), [
    { currentVersion: "12345678", name: "alpha" },
    { currentVersion: "unknown", name: "beta" }
  ]);
  assertEquals(flakeInputUpdates(LOCK, ["missing", "alpha"]), [
    { currentVersion: "12345678", name: "alpha" }
  ]);
  assertEquals(flakeInputUpdates({}, null), []);
  assertEquals(flakeInputRevision(LOCK, "alpha"), "12345678");
  assertEquals(flakeInputRevision(LOCK, "missing"), "unknown");
});

const filtering = "flake input filtering returns exactly selected existing inputs";
test(filtering, (): void => {
  assertProperty(
    defineReplayTarget("tests/pure/ci/updateDiscovery.test.ts", filtering),
    fc.property(INPUT_NAMES, (names: readonly string[]): void => {
      const lock = lockWithInputs(names);
      const selected = names.filter((_name: string, index: number): boolean => index % 2 === 0);
      const actual = flakeInputUpdates(lock, selected);
      const actualNames = actual.map((item): string => item.name);
      assertEquals(actualNames, selected);
    })
  );
});

test("package discovery validates and sorts evaluated versions", (): void => {
  assertEquals(
    packageUpdates({
      alpha: { version: "1.0.0", versionScheme: "semver" },
      ignored: null,
      zeta: { version: "2.0.0", versionScheme: "semver" }
    }),
    [
      { currentVersion: "1.0.0", name: "alpha", versionScheme: "semver" },
      { currentVersion: "2.0.0", name: "zeta", versionScheme: "semver" }
    ]
  );
  const error = assertThrows((): void => {
    packageUpdates([]);
  });
  assertInstanceOf(error, Error);
  assertEquals(error.message, "Invalid package discovery JSON");
  const invalidVersionScheme = assertThrows((): void => {
    packageUpdates({ broken: { version: "1.0.0", versionScheme: "bogus" } });
  });
  assertInstanceOf(invalidVersionScheme, Error);
  assertEquals(invalidVersionScheme.message, "Invalid version scheme for package broken");
});

test("package discovery queries all systems independently of its runner", async (): Promise<void> => {
  const runner = new FakeCommandRunner([
    {
      request: {
        command: ["nix", "eval", "--json", ".#packages", "--apply", NIX_EXPR]
      },
      result: {
        code: 0,
        stderr: "",
        stdout:
          '{"zeta":{"version":"2.0.0","versionScheme":"semver"},"alpha":{"version":"1.0.0","versionScheme":"semver"}}'
      }
    }
  ]);
  assertEquals(await discoverPackage(runner, ["zeta", "alpha"]), [
    { currentVersion: "1.0.0", name: "alpha", versionScheme: "semver" },
    { currentVersion: "2.0.0", name: "zeta", versionScheme: "semver" }
  ]);
  runner.assertExhausted();
});

test("discovery omits disabled reads and runner actions", async (): Promise<void> => {
  const selection = {
    bunDependencies: false,
    flakeInputNames: ["nixpkgs"],
    flakeInputs: false,
    packageNames: ["codex"],
    packages: false
  };
  const runner = new FakeCommandRunner([]);
  assertEquals(await discoverUpdateLanes(selection, runner), []);
  runner.assertExhausted();
});

test("update lanes use stable kind and name ordering", (): void => {
  assertEquals(
    updateLanes(
      [
        { currentVersion: "2", name: "zeta", versionScheme: "semver" },
        { currentVersion: "1", name: "alpha", versionScheme: "semver" }
      ],
      [{ currentVersion: "f", name: "nixpkgs" }],
      true
    ),
    [
      { currentVersion: "bun.lock", kind: "bunDependencies", name: "bunDependencies" },
      { currentVersion: "f", kind: "flakeInput", name: "nixpkgs" },
      { currentVersion: "1", kind: "package", name: "alpha", versionScheme: "semver" },
      { currentVersion: "2", kind: "package", name: "zeta", versionScheme: "semver" }
    ]
  );
});
