import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { createOrUpdatePullRequest } from "coolheadedCi/update/pullRequest.ts";
import { test } from "bun:test";

const success = { code: 0, stderr: "", stdout: "" };
const branch = "update/package/example";
const title = "example: update";
const body = "body";

test("a retry skips the fork PR, edits the same-repository PR and gates its actual head", async () => {
  const runner = new FakeCommandRunner([
    {
      request: { command: ["git", "diff", "--quiet", "--cached"] },
      result: { ...success, code: 1 }
    },
    {
      request: {
        command: ["git", "ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]
      },
      result: { ...success, stdout: `abc123\trefs/heads/${branch}` }
    },
    {
      request: { command: ["git", "fetch", "origin", `refs/heads/${branch}`] },
      result: success
    },
    {
      request: { command: ["git", "rev-parse", "FETCH_HEAD"] },
      result: { ...success, stdout: "abc123" }
    },
    {
      request: { command: ["git", "diff", "--quiet", "--cached", "abc123"] },
      result: success
    },
    {
      request: {
        command: [
          "gh",
          "pr",
          "list",
          "--base",
          "main",
          "--head",
          branch,
          "--json",
          "number,isCrossRepository,autoMergeRequest"
        ]
      },
      result: {
        ...success,
        stdout: JSON.stringify([
          { autoMergeRequest: null, isCrossRepository: true, number: 7 },
          { autoMergeRequest: null, isCrossRepository: false, number: 42 }
        ])
      }
    },
    {
      request: { command: ["gh", "pr", "edit", "42", "--title", title, "--body", body] },
      result: success
    },
    {
      request: {
        command: [
          "gh",
          "api",
          "repos/owner/repository/branches/main/protection/required_status_checks"
        ]
      },
      result: { code: 1, stderr: "not configured", stdout: "" }
    },
    {
      request: {
        command: [
          "gh",
          "api",
          "--paginate",
          "--slurp",
          "repos/owner/repository/rules/branches/main"
        ]
      },
      result: {
        ...success,
        stdout: JSON.stringify([
          [],
          [
            {
              parameters: { required_status_checks: [{ context: "quality" }] },
              type: "required_status_checks"
            }
          ]
        ])
      }
    },
    {
      request: {
        command: ["gh", "pr", "merge", "42", "--auto", "--squash", "--match-head-commit", "abc123"]
      },
      result: success
    }
  ]);
  await createOrUpdatePullRequest(
    {
      autoMerge: true,
      body,
      branch,
      dryRun: false,
      expectedRemoteTip: "previous",
      labels: ["package"],
      preserveExisting: false,
      title
    },
    runner,
    "owner/repository"
  );
  runner.assertExhausted();
});
