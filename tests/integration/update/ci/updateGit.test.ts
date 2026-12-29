import type {
  CommandRequest,
  CommandResult,
  CommandRunner
} from "coolheaded/core/commandRunner.ts";
import { assertEquals, assertRejects } from "coolheadedTestSupport/assert.ts";
import { git, initializedRepositories, realGit } from "./updateGitFixture.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { CommandExitError } from "coolheadedCi/process.ts";
import { createOrUpdatePullRequest } from "coolheadedCi/update/pullRequest.ts";
import path from "node:path";
import { prepareBranch } from "coolheadedCi/update/branch.ts";
import { test } from "bun:test";
import { tmpdir } from "node:os";

const success = { code: 0, stderr: "", stdout: "" };
const branch = "update/package/example";
const ref = `refs/heads/${branch}`;
const config = {
  autoMerge: false,
  body: "body",
  branch,
  dryRun: false,
  expectedRemoteTip: null,
  labels: ["package"],
  preserveExisting: false,
  title: "example: update"
};

test("retrying the original patch after PR creation failed reuses the pushed commit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  let creations = 0;
  let mergeHead = "";
  function github(command: readonly string[]): CommandResult {
    switch (command[2] ?? "") {
      case "list": {
        const requests =
          creations === 2 ? [{ autoMergeRequest: null, isCrossRepository: false, number: 42 }] : [];
        return { ...success, stdout: JSON.stringify(requests) };
      }
      case "create": {
        if (command[1] === "label") {
          assertEquals(command[3], "package");
          return success;
        }
        assertEquals(command.slice(3), [
          "--base",
          "main",
          "--head",
          branch,
          "--title",
          config.title,
          "--body",
          config.body,
          "--label",
          "package"
        ]);
        creations += 1;
        return creations === 1 ? { ...success, code: 1, stderr: "creation failed" } : success;
      }
      case "merge": {
        mergeHead = command[command.indexOf("--match-head-commit") + 1] ?? "";
        return success;
      }
      default: {
        assertEquals(command[1], "api");
        return { ...success, stdout: JSON.stringify({ contexts: ["check"] }) };
      }
    }
  }
  try {
    const { checkout, seed, remote } = await initializedRepositories(root);
    assertEquals(await prepareBranch(branch, realGit(checkout)), { expectedRemoteTip: null });
    await writeFile(`${checkout}/tracked.txt`, "published\n");
    const patch = `${root}/update.patch`;
    await writeFile(patch, `${await git(["diff", "--binary"], checkout)}\n`);
    await git(["restore", "--worktree", "tracked.txt"], checkout);
    await git(["checkout", "main"], checkout);
    await git(["apply", "--index", patch], checkout);
    await writeFile(`${checkout}/tracked.txt`, "unstaged\n");

    const artifact = { ...config, autoMerge: true };
    await assertRejects(
      () => createOrUpdatePullRequest(artifact, realGit(checkout, github), "owner/repo"),
      CommandExitError,
      "creation failed"
    );
    const pushed = await git(["rev-parse", ref], undefined, remote);
    assertEquals(await git(["show", `${pushed}:tracked.txt`], undefined, remote), "published");
    assertEquals(await git(["rev-parse", "HEAD"], checkout), pushed);
    assertEquals(
      await git(["log", "-1", "--format=%B", pushed], undefined, remote),
      `${config.title}\n\n${config.body}\n\nSigned-off-by: Update Test <updates@example.invalid>`
    );

    const original = await git(["rev-parse", "HEAD"], seed);
    await git(["apply", "--index", patch], seed);
    await createOrUpdatePullRequest(artifact, realGit(seed, github), "owner/repo");
    assertEquals(await git(["rev-parse", "HEAD"], seed), original);
    assertEquals(await git(["rev-parse", ref], undefined, remote), pushed);
    assertEquals(mergeHead, pushed);
    assertEquals(creations, 2);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an incompatible concurrent update stops publication before any PR changes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  try {
    const { checkout, seed, remote } = await initializedRepositories(root);
    await git(["push", "origin", `HEAD:${ref}`], seed);
    const advanced = await git(["rev-parse", "HEAD"], seed);
    await writeFile(`${checkout}/tracked.txt`, "new\n");
    await git(["add", "tracked.txt"], checkout);
    await assertRejects(
      () => createOrUpdatePullRequest(config, realGit(checkout)),
      Error,
      "changed since preparation"
    );
    assertEquals(await git(["rev-parse", ref], undefined, remote), advanced);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an update between observation and push is rejected by the original lease", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  try {
    const { checkout, seed, remote } = await initializedRepositories(root);
    await git(["push", "origin", `HEAD:${ref}`], seed);
    const expectedRemoteTip = await git(["rev-parse", "HEAD"], seed);
    await writeFile(`${seed}/tracked.txt`, "concurrent\n");
    await git(["commit", "-am", "advance"], seed);
    const advanced = await git(["rev-parse", "HEAD"], seed);
    await writeFile(`${checkout}/tracked.txt`, "new\n");
    await git(["add", "tracked.txt"], checkout);
    const local = realGit(checkout, () => ({ ...success, stdout: "[]" }));
    const runner: CommandRunner = {
      run: async (request: CommandRequest): Promise<CommandResult> => {
        if (request.command[1] === "push") {
          await git(["push", "origin", `HEAD:${ref}`], seed);
        }
        return local.run(request);
      }
    };
    await assertRejects(
      () => createOrUpdatePullRequest({ ...config, expectedRemoteTip }, runner),
      CommandExitError,
      "git push"
    );
    assertEquals(await git(["rev-parse", ref], undefined, remote), advanced);
  } finally {
    await rm(root, { recursive: true });
  }
});
