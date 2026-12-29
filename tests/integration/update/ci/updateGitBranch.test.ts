import { assertEquals, assertRejects } from "coolheadedTestSupport/assert.ts";
import { git, initializedRepositories, realGit } from "./updateGitFixture.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

    const expectedRemoteTip = await git(["rev-parse", branch], seed);
    assertEquals(await prepareBranch(branch, realGit(checkout)), { expectedRemoteTip });
    assertEquals(
      await git(["rev-parse", "HEAD^"], checkout),
      await git(["rev-parse", "main"], seed)
    );
    assertEquals(await git(["status", "--porcelain"], checkout), "");
    assertEquals(await readFile(`${checkout}/branch.txt`, "utf8"), "branch\n");
    assertEquals(await readFile(`${checkout}/main.txt`, "utf8"), "main\n");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("conflicting update branch aborts rebase and reports failure without pushing fallback", async () => {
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

    await assertRejects(() => prepareBranch(branch, realGit(checkout)), Error, "Rebase conflict");
    assertEquals(await git(["status", "--porcelain"], checkout), "");
    assertEquals(
      await git(["rev-parse", "HEAD"], checkout),
      await git(["rev-parse", `origin/${branch}`], checkout)
    );
    assertEquals(await readFile(`${checkout}/tracked.txt`, "utf8"), "branch\n");
  } finally {
    await rm(root, { recursive: true });
  }
});
