import { git, initializedRepositories, realGit } from "./updateGitFixture.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { assertEquals } from "coolheadedTestSupport/assert.ts";
import path from "node:path";
import { prepareBranch } from "coolheadedCi/update/branch.ts";
import { test } from "bun:test";
import { tmpdir } from "node:os";

async function pushBranch(
  seed: string,
  branch: string,
  file: string,
  content: string
): Promise<void> {
  await git(["checkout", "-B", branch, "main"], seed);
  await writeFile(`${seed}/${file}`, content);
  await git(["add", file], seed);
  await git(["commit", "-m", branch], seed);
  await git(["push", "origin", `${branch}:${branch}`], seed);
}

function existingBranchCommands(
  checkout: string,
  branch: string,
  conflict: boolean
): ConstructorParameters<typeof FakeCommandRunner>[0] {
  return [
    realGit(["git", "fetch", "origin", "main"], checkout),
    realGit(["git", "fetch", "origin", branch], checkout),
    realGit(["git", "checkout", "-B", branch, `origin/${branch}`], checkout),
    realGit(["git", "rebase", "origin/main"], checkout),
    ...(conflict
      ? [
          realGit(["git", "rebase", "--abort"], checkout),
          realGit(["git", "checkout", "-B", branch, "origin/main"], checkout)
        ]
      : [])
  ];
}

test("existing update branch rebases onto main with clean combined tree", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  try {
    const { checkout, seed } = await initializedRepositories(root);
    const branch = "update/package/rebase";
    await pushBranch(seed, branch, "branch.txt", "branch\n");
    await git(["checkout", "main"], seed);
    await writeFile(`${seed}/main.txt`, "main\n");
    await git(["add", "main.txt"], seed);
    await git(["commit", "-m", "main"], seed);
    await git(["push", "origin", "main"], seed);

    const runner = new FakeCommandRunner(existingBranchCommands(checkout, branch, false));
    await prepareBranch(branch, runner);
    runner.assertExhausted();
    assertEquals(await git(["status", "--porcelain"], checkout), "");
    assertEquals(await readFile(`${checkout}/branch.txt`, "utf8"), "branch\n");
    assertEquals(await readFile(`${checkout}/main.txt`, "utf8"), "main\n");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("conflicting update branch aborts rebase then falls back to main", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  try {
    const { checkout, seed } = await initializedRepositories(root);
    const branch = "update/package/conflict";
    await pushBranch(seed, branch, "tracked.txt", "branch\n");
    await git(["checkout", "main"], seed);
    await writeFile(`${seed}/tracked.txt`, "main\n");
    await git(["add", "tracked.txt"], seed);
    await git(["commit", "-m", "main"], seed);
    await git(["push", "origin", "main"], seed);

    const runner = new FakeCommandRunner(existingBranchCommands(checkout, branch, true));
    await prepareBranch(branch, runner);
    runner.assertExhausted();
    assertEquals(await git(["status", "--porcelain"], checkout), "");
    assertEquals(
      await git(["rev-parse", "HEAD"], checkout),
      await git(["rev-parse", "origin/main"], checkout)
    );
    assertEquals(await readFile(`${checkout}/tracked.txt`, "utf8"), "main\n");
  } finally {
    await rm(root, { recursive: true });
  }
});
