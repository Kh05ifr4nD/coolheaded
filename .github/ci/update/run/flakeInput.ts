#!/usr/bin/env bun
import {
  BUN_SNAPSHOT_HASH_FILE_PATH,
  buildBunSnapshotCheck,
  isBunSnapshotHashMismatch,
  updateBunSnapshotHash
} from "coolheaded/repo/bunSnapshot.ts";
import {
  assertOnlyChangedFiles,
  changedFiles,
  currentSystem,
  gitHasChanges,
  readJson,
  run,
  writeOutput
} from "coolheadedCi/process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { flakeInputRevision } from "coolheadedCi/update/discover/flakeInput.ts";

async function repairBunSnapshotHashIfNeeded(
  system: string,
  runner: CommandRunner,
  snapshotFilePath: string
): Promise<void> {
  const result = await buildBunSnapshotCheck(system, runner);

  if (result.code === 0) {
    return;
  }

  const output = `${result.stdout}\n${result.stderr}`;
  if (!isBunSnapshotHashMismatch(output)) {
    throw new Error(output);
  }

  await updateBunSnapshotHash(system, runner, snapshotFilePath);
}

async function runFlakeInput(
  name: string,
  runner: CommandRunner,
  lockFilePath = "flake.lock",
  snapshotFilePath = BUN_SNAPSHOT_HASH_FILE_PATH
): Promise<void> {
  await run(runner, ["nix", "flake", "update", name], { capture: false });

  if (!(await gitHasChanges(runner, ["flake.lock"]))) {
    await writeOutput("updated", "false");
    return;
  }

  await repairBunSnapshotHashIfNeeded(await currentSystem(runner), runner, snapshotFilePath);

  assertOnlyChangedFiles(
    await changedFiles(runner),
    (file: string): boolean => file === "flake.lock" || file === BUN_SNAPSHOT_HASH_FILE_PATH
  );
  await writeOutput("updated", "true");
  await writeOutput("newVersion", flakeInputRevision(await readJson(lockFilePath), name));
  await writeOutput("changelog", "");
}

async function main(args: readonly string[]): Promise<void> {
  const [name] = args;
  if (name === undefined || name.length === 0) {
    throw new Error("Usage: flakeInput.ts <name>");
  }

  await runFlakeInput(name, bunCommandRunner);
}

if (import.meta.main) {
  void main(Bun.argv.slice(2));
}

export { runFlakeInput };
