import { readFile, writeFile } from "node:fs/promises";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";

const BUN_SNAPSHOT_HASH_FILE_PATH = "flake/bunDependencies.nix";
const FAKE_HASH = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

interface BunSnapshotBuildResult {
  readonly code: number;
  readonly stderr: string;
  readonly stdout: string;
}

function bunSnapshotHashPattern(): RegExp {
  return /(?<prefix>hash = ")sha256-[A-Za-z0-9+/=]+(?<suffix>";)/u;
}

function bunSnapshotHash(content: string): string {
  const match = bunSnapshotHashPattern().exec(content);
  if (match?.[0] === undefined) {
    throw new Error("Missing Bun snapshot hash");
  }

  const hashMatch = /sha256-[A-Za-z0-9+/=]+/u.exec(match[0]);
  if (hashMatch?.[0] === undefined) {
    throw new Error("Malformed Bun snapshot hash");
  }

  return hashMatch[0];
}

function replaceBunSnapshotHash(content: string, hash: string): string {
  const pattern = bunSnapshotHashPattern();
  if (!pattern.test(content)) {
    throw new Error("Missing Bun snapshot hash");
  }

  return content.replace(pattern, `$<prefix>${hash}$<suffix>`);
}

function bunSnapshotBuildCommand(system: string): readonly string[] {
  return ["nix", "build", `.#checks.${system}.bunDependencies`, "--no-link", "--print-build-logs"];
}

function parsedNixHash(output: string): string {
  const match = /got:\s+(?<hash>sha256-[A-Za-z0-9+/=]+)/u.exec(output);
  if (match?.groups?.["hash"] === undefined) {
    throw new Error(`Unable to parse Nix fixed-output hash from output:\n${output}`);
  }

  return match.groups["hash"];
}

function isBunSnapshotHashMismatch(output: string): boolean {
  return (
    output.includes("coolheaded-bun-dependencies") && /got:\s+sha256-[A-Za-z0-9+/=]+/u.test(output)
  );
}

async function buildBunSnapshotCheck(
  system: string,
  runner: CommandRunner
): Promise<BunSnapshotBuildResult> {
  const [command, ...args] = bunSnapshotBuildCommand(system);
  if (command === undefined) {
    throw new Error("Missing Bun snapshot build command");
  }

  const output = await runner.run({ command: [command, ...args] });

  return {
    code: output.code,
    stderr: output.stderr.trim(),
    stdout: output.stdout.trim()
  };
}

async function buildBunSnapshotHash(system: string, runner: CommandRunner): Promise<string> {
  const result = await buildBunSnapshotCheck(system, runner);
  if (result.code === 0) {
    throw new Error("Expected fake Bun snapshot hash to fail, but the build succeeded");
  }

  return parsedNixHash(`${result.stdout}\n${result.stderr}`);
}

async function buildBunSnapshotHashWithFakeHash(
  system: string,
  original: string,
  fake: string,
  runner: CommandRunner,
  filePath: string
): Promise<string> {
  await writeFile(filePath, fake);
  try {
    return await buildBunSnapshotHash(system, runner);
  } finally {
    await writeFile(filePath, original);
  }
}

async function updateBunSnapshotHash(
  system: string,
  runner: CommandRunner,
  filePath = BUN_SNAPSHOT_HASH_FILE_PATH
): Promise<void> {
  const original = await readFile(filePath, "utf8");
  const fake = replaceBunSnapshotHash(original, FAKE_HASH);
  const hash = await buildBunSnapshotHashWithFakeHash(system, original, fake, runner, filePath);

  await writeFile(filePath, replaceBunSnapshotHash(original, hash));
}

export {
  buildBunSnapshotCheck,
  BUN_SNAPSHOT_HASH_FILE_PATH,
  bunSnapshotBuildCommand,
  bunSnapshotHash,
  isBunSnapshotHashMismatch,
  parsedNixHash,
  replaceBunSnapshotHash,
  updateBunSnapshotHash
};
export type { BunSnapshotBuildResult };
