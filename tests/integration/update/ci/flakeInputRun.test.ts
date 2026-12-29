import { assertEquals, assertRejects } from "coolheadedTestSupport/assert.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import path from "node:path";
import { runFlakeInput } from "coolheadedCi/update/run/flakeInput.ts";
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

async function outputFixture(): Promise<{
  readonly lock: string;
  readonly output: string;
  readonly previousOutput: string | undefined;
  readonly root: string;
  readonly snapshot: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  const lock = `${root}/flake.lock`;
  const output = `${root}/output`;
  const snapshot = `${root}/bunDependencies.nix`;
  const previousOutput = Bun.env["GITHUB_OUTPUT"];
  await writeFile(
    lock,
    JSON.stringify({
      nodes: {
        example: { locked: { rev: "1234567890abcdef" } },
        root: { inputs: { example: "example" } }
      }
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

test("flake input update stops without later commands when lock is unchanged", async () => {
  const fixture = await outputFixture();
  try {
    const runner = new FakeCommandRunner([
      { request: { command: ["nix", "flake", "update", "example"] }, result: success },
      {
        request: { command: ["git", "diff", "--quiet", "flake.lock"] },
        result: success
      }
    ]);
    await runFlakeInput("example", runner, fixture.lock, fixture.snapshot);
    runner.assertExhausted();
    assertEquals(await readFile(fixture.output, "utf8"), "updated=false\n");
  } finally {
    restoreOutput(fixture.previousOutput);
    await rm(fixture.root, { recursive: true });
  }
});

test("flake input update repairs only a Bun snapshot mismatch before outputs", async () => {
  const fixture = await outputFixture();
  const mismatch = "hash mismatch in coolheaded-bun-dependencies\n got: sha256-newSnapshotHash=";
  try {
    const runner = new FakeCommandRunner([
      { request: { command: ["nix", "flake", "update", "example"] }, result: success },
      {
        request: { command: ["git", "diff", "--quiet", "flake.lock"] },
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
        request: { command: buildCommand },
        result: { code: 1, stderr: mismatch, stdout: "" }
      },
      {
        request: { command: ["git", "diff", "--name-only"] },
        result: { code: 0, stderr: "", stdout: "flake.lock\nflake/bunDependencies.nix\n" }
      }
    ]);
    await runFlakeInput("example", runner, fixture.lock, fixture.snapshot);
    runner.assertExhausted();
    assertEquals(await readFile(fixture.snapshot, "utf8"), 'hash = "sha256-newSnapshotHash=";\n');
    assertEquals(
      await readFile(fixture.output, "utf8"),
      "updated=true\nnewVersion=12345678\nchangelog=\n"
    );
  } finally {
    restoreOutput(fixture.previousOutput);
    await rm(fixture.root, { recursive: true });
  }
});

test("flake input update rejects unrelated snapshot failures before outputs", async () => {
  const fixture = await outputFixture();
  try {
    const runner = new FakeCommandRunner([
      { request: { command: ["nix", "flake", "update", "example"] }, result: success },
      {
        request: { command: ["git", "diff", "--quiet", "flake.lock"] },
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
        result: { code: 1, stderr: "unrelated failure", stdout: "" }
      }
    ]);
    await assertRejects(() => runFlakeInput("example", runner, fixture.lock, fixture.snapshot));
    runner.assertExhausted();
    assertEquals(await readFile(fixture.output, "utf8"), "");
  } finally {
    restoreOutput(fixture.previousOutput);
    await rm(fixture.root, { recursive: true });
  }
});
