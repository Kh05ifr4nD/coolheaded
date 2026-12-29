import { assertEquals, assertRejects } from "coolheadedTestSupport/assert.ts";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { createOrUpdatePullRequest } from "coolheadedCi/update/pullRequest.ts";
import { test } from "bun:test";

const success = { code: 0, stderr: "", stdout: "" };
const config = {
  autoMerge: false,
  body: "body",
  branch: "update/package/example",
  dryRun: false,
  expectedRemoteTip: null,
  labels: ["package"],
  preserveExisting: false,
  title: "example: update"
};
test("auto-merge rejects missing repository before commands", async (): Promise<void> => {
  await Promise.all(
    [undefined, ""].map(async (repository: string | undefined): Promise<void> => {
      const runner = new FakeCommandRunner([]);
      await assertRejects(() =>
        createOrUpdatePullRequest({ ...config, autoMerge: true }, runner, repository)
      );
      assertEquals(runner.calls(), []);
      runner.assertExhausted();
    })
  );
});

test("an empty index requires no publication even for an existing branch", async (): Promise<void> => {
  const runner = new FakeCommandRunner([
    { request: { command: ["git", "diff", "--quiet", "--cached"] }, result: success }
  ]);
  await createOrUpdatePullRequest({ ...config, expectedRemoteTip: "existing" }, runner);
  runner.assertExhausted();
});

test("a failed diff never starts publication", async (): Promise<void> => {
  const runner = new FakeCommandRunner([
    {
      request: { command: ["git", "diff", "--quiet", "--cached"] },
      result: { code: 128, stderr: "index unreadable", stdout: "" }
    }
  ]);
  await assertRejects(() => createOrUpdatePullRequest(config, runner), Error, "index unreadable");
  runner.assertExhausted();
});
