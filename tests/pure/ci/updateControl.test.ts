import { assertEquals, assertRejects } from "coolheadedTestSupport/assert.ts";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { prepareBranch } from "coolheadedCi/update/branch.ts";
import { test } from "bun:test";

const success = { code: 0, stderr: "", stdout: "" };
const branch = "update/package/example";
const ref = `refs/heads/${branch}`;
const lookup = { command: ["git", "ls-remote", "--exit-code", "--heads", "origin", ref] } as const;

test("missing update branch starts at the selected base", async () => {
  const base = "release";
  const runner = new FakeCommandRunner([
    { request: { command: ["git", "fetch", "origin", base] }, result: success },
    { request: lookup, result: { ...success, code: 2 } },
    { request: { command: ["git", "checkout", "-B", branch, `origin/${base}`] }, result: success }
  ]);
  assertEquals(await prepareBranch(branch, runner, base), { expectedRemoteTip: null });
  runner.assertExhausted();
});

test("failed remote lookup does not imply a missing branch", async () => {
  const runner = new FakeCommandRunner([
    { request: { command: ["git", "fetch", "origin", "main"] }, result: success },
    { request: lookup, result: { ...success, code: 128, stderr: "unavailable" } }
  ]);
  await assertRejects(() => prepareBranch(branch, runner), Error, "unavailable");
  runner.assertExhausted();
});

test("non-conflict rebase error aborts without falling back to main", async () => {
  const runner = new FakeCommandRunner([
    { request: { command: ["git", "fetch", "origin", "main"] }, result: success },
    { request: lookup, result: { ...success, stdout: `old\t${ref}` } },
    { request: { command: ["git", "fetch", "origin", ref] }, result: success },
    {
      request: { command: ["git", "rev-parse", "FETCH_HEAD"] },
      result: { ...success, stdout: "fetched" }
    },
    { request: { command: ["git", "checkout", "-B", branch, "fetched"] }, result: success },
    { request: { command: ["git", "rebase", "origin/main"] }, result: { ...success, code: 128 } },
    { request: { command: ["git", "ls-files", "--unmerged"] }, result: success },
    { request: { command: ["git", "rebase", "--abort"] }, result: success }
  ]);
  await assertRejects(() => prepareBranch(branch, runner), Error, "Rebase failed");
  runner.assertExhausted();
});
