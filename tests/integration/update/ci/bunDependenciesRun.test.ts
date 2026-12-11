import { assertEquals, assertRejects, assertStringIncludes } from "coolheadedTestSupport/assert.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import path from "node:path";
import { runBunDependencyUpdate } from "coolheadedCi/update/run/bunDependencies.ts";
import { test } from "bun:test";
import { tmpdir } from "node:os";

const success = { code: 0, stderr: "", stdout: "" };
const system = "x86_64-linux";
const buildCommand = [
  "nix",
  "build",
  `.#checks.${system}.bunDependencies`,
  "--no-link",
  "--print-build-logs"
] as const;

async function fixture(): Promise<{
  readonly lock: string;
  readonly output: string;
  readonly previousOutput: string | undefined;
  readonly root: string;
  readonly snapshot: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  const lock = `${root}/bun.lock`;
  const output = `${root}/output`;
  const snapshot = `${root}/bunDependencies.nix`;
  const previousOutput = Bun.env["GITHUB_OUTPUT"];
  await writeFile(
    lock,
    JSON.stringify({
      packages: { effect: ["effect@1.0.0", "", {}] },
      workspaces: { "": { dependencies: { effect: "*" } } }
    })
  );
  await writeFile(output, "");
  await writeFile(snapshot, 'hash = "sha256-old=";\n');
  Bun.env["GITHUB_OUTPUT"] = output;
  return { lock, output, previousOutput, root, snapshot };
}

function restoreOutput(previous: string | undefined): void {
  if (previous === undefined) {
    delete Bun.env["GITHUB_OUTPUT"];
  } else {
    Bun.env["GITHUB_OUTPUT"] = previous;
  }
}

test("Bun dependency update reports lock and snapshot changes after repair", async () => {
  const files = await fixture();
  const mismatch = "hash mismatch in coolheaded-bun-dependencies\n got: sha256-newSnapshotHash=";
  try {
    const runner = new FakeCommandRunner([
      {
        effect: (): Promise<void> =>
          writeFile(
            files.lock,
            JSON.stringify({
              packages: { effect: ["effect@1.1.0", "", {}] },
              workspaces: { "": { dependencies: { effect: "*" } } }
            })
          ),
        request: { command: ["bun", "update", "--lockfile-only", "--ignore-scripts"] },
        result: success
      },
      {
        request: { command: ["git", "diff", "--quiet", files.lock, "package.json"] },
        result: { code: 1, stderr: "", stdout: "" }
      },
      {
        request: {
          command: ["nix", "eval", "--impure", "--raw", "--expr", "builtins.currentSystem"]
        },
        result: { code: 0, stderr: "", stdout: system }
      },
      {
        request: { command: buildCommand },
        result: { code: 1, stderr: mismatch, stdout: "" }
      },
      {
        request: { command: ["git", "diff", "--name-only"] },
        result: { code: 0, stderr: "", stdout: `package.json\n${files.lock}\n${files.snapshot}\n` }
      }
    ]);
    await runBunDependencyUpdate(runner, files.lock, files.snapshot);
    runner.assertExhausted();
    const output = await readFile(files.output, "utf8");
    assertStringIncludes(output, "updated=true\nnewVersion=Bun dependencies\n");
    assertStringIncludes(output, "effect: 1.0.0 -> 1.1.0");
  } finally {
    restoreOutput(files.previousOutput);
    await rm(files.root, { recursive: true });
  }
});

test("Bun dependency update stops when lock and snapshot remain unchanged", async () => {
  const files = await fixture();
  try {
    const runner = new FakeCommandRunner([
      {
        request: { command: ["bun", "update", "--lockfile-only", "--ignore-scripts"] },
        result: success
      },
      {
        request: { command: ["git", "diff", "--quiet", files.lock, "package.json"] },
        result: success
      },
      {
        request: {
          command: ["nix", "eval", "--impure", "--raw", "--expr", "builtins.currentSystem"]
        },
        result: { code: 0, stderr: "", stdout: system }
      },
      {
        request: { command: buildCommand },
        result: {
          code: 1,
          stderr: "coolheaded-bun-dependencies\n got: sha256-old=",
          stdout: ""
        }
      },
      {
        request: { command: ["git", "diff", "--quiet", files.snapshot] },
        result: success
      }
    ]);
    await runBunDependencyUpdate(runner, files.lock, files.snapshot);
    runner.assertExhausted();
    assertEquals(await readFile(files.output, "utf8"), "updated=false\n");
  } finally {
    restoreOutput(files.previousOutput);
    await rm(files.root, { recursive: true });
  }
});

test("Bun dependency update restores snapshot and writes no outputs on unexpected success", async () => {
  const files = await fixture();
  try {
    const runner = new FakeCommandRunner([
      {
        request: { command: ["bun", "update", "--lockfile-only", "--ignore-scripts"] },
        result: success
      },
      {
        request: { command: ["git", "diff", "--quiet", files.lock, "package.json"] },
        result: success
      },
      {
        request: {
          command: ["nix", "eval", "--impure", "--raw", "--expr", "builtins.currentSystem"]
        },
        result: { code: 0, stderr: "", stdout: system }
      },
      { request: { command: buildCommand }, result: success }
    ]);
    await assertRejects(() => runBunDependencyUpdate(runner, files.lock, files.snapshot));
    runner.assertExhausted();
    assertEquals(await readFile(files.snapshot, "utf8"), 'hash = "sha256-old=";\n');
    assertEquals(await readFile(files.output, "utf8"), "");
  } finally {
    restoreOutput(files.previousOutput);
    await rm(files.root, { recursive: true });
  }
});

test.each(["./package.json", "../package.json", "package.json/extra", "packages/evil/update.ts"])(
  "Bun dependency update refuses unreviewed changed path %s before publishing outputs",
  async (unexpected): Promise<void> => {
    const files = await fixture();
    try {
      const runner = new FakeCommandRunner([
        {
          request: { command: ["bun", "update", "--lockfile-only", "--ignore-scripts"] },
          result: success
        },
        {
          request: { command: ["git", "diff", "--quiet", files.lock, "package.json"] },
          result: { code: 1, stderr: "", stdout: "" }
        },
        {
          request: {
            command: ["nix", "eval", "--impure", "--raw", "--expr", "builtins.currentSystem"]
          },
          result: { code: 0, stderr: "", stdout: system }
        },
        {
          request: { command: buildCommand },
          result: { code: 1, stderr: "coolheaded-bun-dependencies\n got: sha256-new=", stdout: "" }
        },
        {
          request: { command: ["git", "diff", "--name-only"] },
          result: { code: 0, stderr: "", stdout: `${files.lock}\n${unexpected}\n` }
        }
      ]);
      await assertRejects(
        () => runBunDependencyUpdate(runner, files.lock, files.snapshot),
        Error,
        `Unexpected changed files: ${unexpected}`
      );
      assertEquals(await readFile(files.output, "utf8"), "");
      runner.assertExhausted();
    } finally {
      restoreOutput(files.previousOutput);
      await rm(files.root, { recursive: true });
    }
  }
);
