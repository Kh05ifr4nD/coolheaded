import {
  branchRulesHaveRequiredChecks,
  classicProtectionHasRequiredChecks,
  parseConfig
} from "coolheadedCi/update/pullRequest.ts";
import { describe, expect, it } from "bun:test";
import { assertEquals } from "coolheadedTestSupport/assert.ts";

const OBJECT_ID_LENGTH = 40;

describe("update pull request config", (): void => {
  it("defaults to automated dependency labels and auto-merge", (): void => {
    assertEquals(
      parseConfig([
        "--branch",
        "update/package/examplePackage",
        "--expected-remote-tip",
        "",
        "--title",
        "examplePackage: 1.0.0 -> 1.0.1"
      ]),
      {
        autoMerge: true,
        body: "",
        branch: "update/package/examplePackage",
        dryRun: false,
        expectedRemoteTip: null,
        labels: ["dependencies", "automated"],
        preserveExisting: false,
        title: "examplePackage: 1.0.0 -> 1.0.1"
      }
    );
  });

  it("parses explicit labels, body, dry-run, and disabled auto-merge", (): void => {
    assertEquals(
      parseConfig([
        "--branch",
        "update/bunDependencies",
        "--expected-remote-tip",
        "a".repeat(OBJECT_ID_LENGTH),
        "--preserve-existing",
        "--title",
        "bun.lock: update Bun dependencies",
        "--body",
        "effect: 1 -> 2",
        "--labels",
        "dependencies,automated,bunDependencies",
        "--auto-merge",
        "false",
        "--dry-run"
      ]),
      {
        autoMerge: false,
        body: "effect: 1 -> 2",
        branch: "update/bunDependencies",
        dryRun: true,
        expectedRemoteTip: "a".repeat(OBJECT_ID_LENGTH),
        labels: ["dependencies", "automated", "bunDependencies"],
        preserveExisting: true,
        title: "bun.lock: update Bun dependencies"
      }
    );
  });
  it("requires an explicit empty lease or full object id", (): void => {
    const args = ["--branch", "example", "--title", "test"];
    expect(() => parseConfig(args)).toThrow("Usage");
    for (const tip of ["abc", "b".repeat(OBJECT_ID_LENGTH + 1), "q".repeat(OBJECT_ID_LENGTH)]) {
      expect(() => parseConfig([...args, "--expected-remote-tip", tip])).toThrow("remote commit");
    }
    const sha256 = "a".repeat(64);
    assertEquals(parseConfig([...args, "--expected-remote-tip", sha256]).expectedRemoteTip, sha256);
  });
});

describe("update pull request auto-merge gates", (): void => {
  it("recognizes classic required status checks", (): void => {
    assertEquals(classicProtectionHasRequiredChecks({ contexts: ["CI / check"] }), true);
    assertEquals(classicProtectionHasRequiredChecks({ checks: [{ context: "CI / check" }] }), true);
    assertEquals(classicProtectionHasRequiredChecks({ checks: [], contexts: [] }), false);
  });

  it("requires a concrete check in the rules GitHub applied to this branch", (): void => {
    const checks = {
      parameters: { required_status_checks: [{ context: "CI / check" }] },
      type: "required_status_checks"
    };
    assertEquals(branchRulesHaveRequiredChecks([checks]), true);
    assertEquals(branchRulesHaveRequiredChecks([{ ...checks, type: "deletion" }]), false);
    assertEquals(
      branchRulesHaveRequiredChecks([{ ...checks, parameters: { required_status_checks: [] } }]),
      false
    );
    assertEquals(branchRulesHaveRequiredChecks({ rules: [checks] }), false);
  });
});
