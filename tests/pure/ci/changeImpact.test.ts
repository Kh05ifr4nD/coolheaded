import {
  SYSTEM_TARGETS,
  buildMatrix,
  changedActivatedChecks,
  changedDerivationChecks,
  checksFromInput,
  comparesCheckedOutBase,
  requestedActivatedChecks,
  selectBaselineRevision
} from "coolheadedCi/impact.ts";
import { assertProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { describe, it, test } from "bun:test";
import type { CommandRequest } from "coolheaded/core/commandRunner.ts";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { activatedCheckKind } from "coolheadedCi/model.ts";
import { assertEquals } from "coolheadedTestSupport/assert.ts";
import fc from "fast-check";

const GIT_REVISION_LENGTH = 40;

function defineInputTests(): void {
  it("parses explicit check inputs", (): void => {
    assertEquals(checksFromInput("betaPackage alphaPackage betaPackage"), [
      "alphaPackage",
      "betaPackage"
    ]);
    assertEquals(checksFromInput(""), []);
  });

  it("compares checked-out bases for review and main-branch events", (): void => {
    assertEquals(comparesCheckedOutBase("pull_request"), true);
    assertEquals(comparesCheckedOutBase("merge_group"), true);
    assertEquals(comparesCheckedOutBase("push"), true);
    assertEquals(comparesCheckedOutBase("workflow_dispatch"), false);
    assertEquals(comparesCheckedOutBase(), false);
  });
}

function defineBaselineTests(): void {
  it("uses the push event before as the baseline revision", (): void => {
    const before = "a".repeat(GIT_REVISION_LENGTH);
    assertEquals(selectBaselineRevision("push", before), before);
  });

  it("uses the first parent for pull request baselines", (): void => {
    assertEquals(selectBaselineRevision("pull_request", "b".repeat(GIT_REVISION_LENGTH)), "HEAD^1");
  });

  it("falls back from an all-zero push before", (): void => {
    assertEquals(selectBaselineRevision("push", "0".repeat(GIT_REVISION_LENGTH)), "HEAD^1");
    assertEquals(selectBaselineRevision("push", "invalid"), "HEAD^1");
  });

  it("activates every available check when the baseline cannot resolve", async (): Promise<void> => {
    const baseline = "a".repeat(GIT_REVISION_LENGTH);
    const runner = new FakeCommandRunner([
      {
        assertRequest: ({ command }: CommandRequest): void => {
          assertEquals(command, ["git", "rev-parse", "--verify", `${baseline}^{commit}`]);
        },
        result: { code: 1, stderr: "unknown revision", stdout: "" }
      }
    ]);
    const availableBySystem = Object.fromEntries(
      SYSTEM_TARGETS.map(({ system }) => [system, ["shared"]])
    );
    const currentDrvPathsBySystem = Object.fromEntries(
      SYSTEM_TARGETS.map(({ system }) => [system, { shared: "/nix/store/current.drv" }])
    );

    assertEquals(
      await requestedActivatedChecks(
        { before: baseline, name: "push" },
        undefined,
        undefined,
        availableBySystem,
        currentDrvPathsBySystem,
        runner
      ),
      buildMatrix(["shared"], availableBySystem)
    );
    runner.assertExhausted();
  });

  it("activates all checks when any baseline evaluation fails", async (): Promise<void> => {
    const baseline = "a".repeat(GIT_REVISION_LENGTH);
    const resolvedBaseline = "resolved-baseline";
    const baselineFlakeRefs: string[] = [];
    const runner = new FakeCommandRunner([
      {
        assertRequest: ({ command }: CommandRequest): void => {
          assertEquals(command, ["git", "rev-parse", "--verify", `${baseline}^{commit}`]);
        },
        result: { code: 0, stderr: "", stdout: `${resolvedBaseline}\n` }
      },
      ...SYSTEM_TARGETS.map(() => ({
        assertRequest: ({ command }: CommandRequest): void => {
          if (command[0] !== "nix") {
            throw new Error(`Expected Nix evaluation, received ${command.join(" ")}`);
          }
          const flakeRef = command.at(3);
          if (flakeRef === undefined) {
            throw new Error("Nix evaluation is missing its flake reference");
          }
          baselineFlakeRefs.push(flakeRef);
        },
        result: { code: 1, stderr: "evaluation failed", stdout: "" }
      }))
    ]);
    const availableBySystem = Object.fromEntries(
      SYSTEM_TARGETS.map(({ system }) => [system, ["shared"]])
    );
    const currentDrvPathsBySystem = Object.fromEntries(
      SYSTEM_TARGETS.map(({ system }) => [system, { shared: "/nix/store/current.drv" }])
    );

    assertEquals(
      await requestedActivatedChecks(
        { before: baseline, name: "push" },
        undefined,
        undefined,
        availableBySystem,
        currentDrvPathsBySystem,
        runner
      ),
      buildMatrix(["shared"], availableBySystem)
    );
    assertEquals(
      baselineFlakeRefs.every((flakeRef: string): boolean =>
        flakeRef.includes(`?rev=${encodeURIComponent(resolvedBaseline)}#checks.`)
      ),
      true
    );
    assertEquals(
      new Set(
        baselineFlakeRefs.map((flakeRef: string): string => flakeRef.replace(/#checks\..*$/u, ""))
      ).size,
      1
    );
    runner.assertExhausted();
  });
}

function defineDerivationTests(): void {
  it("classifies bunDependencies as a Bun snapshot", (): void => {
    assertEquals(activatedCheckKind("bunDependencies"), "bunSnapshot");
    assertEquals(activatedCheckKind("bun"), "package");
    assertEquals(activatedCheckKind("minerUFull"), "package");
    assertEquals(activatedCheckKind("minerUTorch"), "package");
  });

  it("selects checks whose derivation identity changed", (): void => {
    assertEquals(
      changedDerivationChecks(
        {
          changed: "/nix/store/source-changed.drv",
          removed: "/nix/store/source-removed.drv",
          unchanged: "/nix/store/source-unchanged.drv"
        },
        {
          added: "/nix/store/target-added.drv",
          changed: "/nix/store/target-changed.drv",
          unchanged: "/nix/store/source-unchanged.drv"
        }
      ),
      ["added", "changed"]
    );
  });

  it("keeps derivation changes scoped to the affected system", (): void => {
    assertEquals(
      changedActivatedChecks(
        {
          "aarch64-darwin": {
            bunDependencies: "/nix/store/darwin-bun-snapshot-old.drv",
            shared: "/nix/store/darwin-shared.drv"
          },
          "aarch64-linux": {
            linuxOnly: "/nix/store/arm-old.drv",
            shared: "/nix/store/arm-shared.drv"
          },
          "x86_64-linux": {
            linuxOnly: "/nix/store/x86-old.drv",
            shared: "/nix/store/x86-shared.drv"
          }
        },
        {
          "aarch64-darwin": {
            bunDependencies: "/nix/store/darwin-bun-snapshot-new.drv",
            shared: "/nix/store/darwin-shared.drv"
          },
          "aarch64-linux": {
            linuxOnly: "/nix/store/arm-new.drv",
            shared: "/nix/store/arm-shared.drv"
          },
          "x86_64-linux": {
            linuxOnly: "/nix/store/x86-old.drv",
            shared: "/nix/store/x86-shared.drv"
          }
        }
      ),
      [
        {
          kind: "bunSnapshot",
          name: "bunDependencies",
          runner: "macos-26",
          system: "aarch64-darwin"
        },
        {
          kind: "package",
          name: "linuxOnly",
          runner: "ubuntu-24.04-arm",
          system: "aarch64-linux"
        }
      ]
    );
  });

  it("builds only activated checks available on each system", (): void => {
    assertEquals(
      buildMatrix(["bunDependencies", "linuxOnly", "shared"], {
        "aarch64-darwin": ["shared"],
        "aarch64-linux": ["shared"],
        "x86_64-linux": ["bunDependencies", "linuxOnly", "shared"]
      }),
      [
        { kind: "package", name: "shared", runner: "macos-26", system: "aarch64-darwin" },
        { kind: "package", name: "shared", runner: "ubuntu-24.04-arm", system: "aarch64-linux" },
        {
          kind: "bunSnapshot",
          name: "bunDependencies",
          runner: "ubuntu-24.04",
          system: "x86_64-linux"
        },
        {
          kind: "package",
          name: "linuxOnly",
          runner: "ubuntu-24.04",
          system: "x86_64-linux"
        },
        { kind: "package", name: "shared", runner: "ubuntu-24.04", system: "x86_64-linux" }
      ]
    );
  });
}

const MAX_CHECK_IDENTIFIER = 1_000_000;
const checkIdentifiers = fc.uniqueArray(fc.integer({ max: MAX_CHECK_IDENTIFIER, min: 0 }), {
  minLength: 1
});
describe("CI change impact discovery", (): void => {
  defineInputTests();
  defineBaselineTests();
  defineDerivationTests();
});

const derivationName = "change impact selects exactly generated changed derivations";
test(derivationName, (): void => {
  assertProperty(
    defineReplayTarget("tests/pure/ci/changeImpact.test.ts", derivationName),
    fc.property(
      checkIdentifiers,
      fc.nat(),
      (identifiers: readonly number[], selectedIndex: number): void => {
        const names = identifiers.map((identifier: number): string => `check${identifier}`);
        const changedName = names.at(selectedIndex % names.length);
        if (changedName === undefined) {
          throw new TypeError("Generated check names must not be empty");
        }
        const before = Object.fromEntries(
          names.map((name: string): readonly [string, string] => [name, `/old/${name}`])
        );
        const after = {
          ...before,
          added: "/new/added",
          [changedName]: `/new/${changedName}`
        };

        assertEquals(changedDerivationChecks(before, after), ["added", changedName].toSorted());
      }
    )
  );
});
