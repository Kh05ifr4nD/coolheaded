import { assertEquals, assertInstanceOf, assertRejects } from "coolheadedTestSupport/assert.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { UpdateError } from "coolheaded/core/updateScript.ts";
import path from "node:path";
import { runPackage } from "coolheadedCi/update/run/package.ts";
import { test } from "bun:test";
import { tmpdir } from "node:os";

const success = { code: 0, stderr: "", stdout: "" };
const name = "example";
const system = "x86_64-linux";
const packageSystem = "aarch64-darwin";
const updateCommand = ["bun", "run", `packages/${name}/update.ts`] as const;
const allowedFilesExpression = `
let
  config = builtins.fromJSON (builtins.getEnv "PACKAGE_UPDATE_CONFIG");
  flake = builtins.getFlake (toString ./.);
  systems = builtins.attrNames flake.packages;
  availableSystems = builtins.filter (
    system: builtins.hasAttr config.name flake.packages.\${system}
  ) systems;
  system =
    if builtins.elem config.currentSystem availableSystems then
      config.currentSystem
    else
      builtins.head availableSystems;
  package = builtins.getAttr config.name flake.packages.\${system};
in
  {
    inherit system;
    updateAllowedFiles = package.passthru.updateAllowedFiles or [];
  }
`;

async function outputFixture(): Promise<{
  readonly output: string;
  readonly previousOutput: string | undefined;
  readonly root: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  const output = `${root}/output`;
  const previousOutput = Bun.env["GITHUB_OUTPUT"];
  await writeFile(output, "");
  Bun.env["GITHUB_OUTPUT"] = output;
  return { output, previousOutput, root };
}

function restoreOutput(previous: string | undefined): void {
  if (previous === undefined) {
    delete Bun.env["GITHUB_OUTPUT"];
  } else {
    Bun.env["GITHUB_OUTPUT"] = previous;
  }
}

function changedPrefix(files: string): ConstructorParameters<typeof FakeCommandRunner>[0] {
  return [
    { request: { command: updateCommand }, result: success },
    {
      request: { command: ["git", "diff", "--quiet"] },
      result: { code: 1, stderr: "", stdout: "" }
    },
    {
      request: {
        command: ["nix", "eval", "--impure", "--raw", "--expr", "builtins.currentSystem"]
      },
      result: { code: 0, stderr: "", stdout: system }
    },
    {
      request: {
        command: ["nix", "eval", "--json", "--impure", "--expr", allowedFilesExpression],
        env: { PACKAGE_UPDATE_CONFIG: JSON.stringify({ currentSystem: system, name }) }
      },
      result: {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({ system: packageSystem, updateAllowedFiles: [] })
      }
    },
    {
      request: { command: ["git", "diff", "--name-only"] },
      result: { code: 0, stderr: "", stdout: files }
    }
  ];
}

test("package update stops without evaluation when updater changes nothing", async () => {
  const fixture = await outputFixture();
  try {
    const runner = new FakeCommandRunner([
      { request: { command: updateCommand }, result: success },
      { request: { command: ["git", "diff", "--quiet"] }, result: success }
    ]);
    await runPackage(name, runner, undefined, "1.0.0");
    runner.assertExhausted();
    assertEquals(await readFile(fixture.output, "utf8"), "updated=false\n");
  } finally {
    restoreOutput(fixture.previousOutput);
    await rm(fixture.root, { recursive: true });
  }
});

test("package update validates changes and version before publishing outputs", async () => {
  const fixture = await outputFixture();
  const attr = `.#packages.${packageSystem}.${JSON.stringify(name)}`;
  try {
    const runner = new FakeCommandRunner([
      ...changedPrefix(`packages/${name}/pin.json\n`),
      {
        request: { command: ["nix", "eval", "--raw", `${attr}.version`] },
        result: { code: 0, stderr: "", stdout: "1.1.0" }
      },
      {
        request: { command: ["nix", "eval", "--raw", `${attr}.meta.changelog`] },
        result: { code: 1, stderr: "missing", stdout: "" }
      }
    ]);
    await runPackage(name, runner, undefined, "1.0.0");
    runner.assertExhausted();
    assertEquals(
      await readFile(fixture.output, "utf8"),
      "updated=true\nnewVersion=1.1.0\nchangelog=\n"
    );
  } finally {
    restoreOutput(fixture.previousOutput);
    await rm(fixture.root, { recursive: true });
  }
});

test("package update writes no success output for unrelated changes", async () => {
  const fixture = await outputFixture();
  try {
    const runner = new FakeCommandRunner(changedPrefix("README.md\n"));
    await assertRejects(() => runPackage(name, runner, undefined, "1.0.0"));
    runner.assertExhausted();
    assertEquals(await readFile(fixture.output, "utf8"), "");
  } finally {
    restoreOutput(fixture.previousOutput);
    await rm(fixture.root, { recursive: true });
  }
});

test("package update rejects a nonadvanced version before success outputs", async () => {
  const fixture = await outputFixture();
  const attr = `.#packages.${packageSystem}.${JSON.stringify(name)}`;
  try {
    const runner = new FakeCommandRunner([
      ...changedPrefix(`packages/${name}/pin.json\n`),
      {
        request: { command: ["nix", "eval", "--raw", `${attr}.version`] },
        result: { code: 0, stderr: "", stdout: "1.0.0" }
      }
    ]);
    const error = await assertRejects(() => runPackage(name, runner, undefined, "1.0.0"));
    assertInstanceOf(error, UpdateError);
    runner.assertExhausted();
    assertEquals(await readFile(fixture.output, "utf8"), "");
  } finally {
    restoreOutput(fixture.previousOutput);
    await rm(fixture.root, { recursive: true });
  }
});
