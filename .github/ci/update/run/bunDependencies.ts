#!/usr/bin/env bun
import { BUN_SNAPSHOT_HASH_FILE_PATH, updateBunSnapshotHash } from "coolheaded/repo/bunSnapshot.ts";
import {
  assertOnlyChangedFiles,
  changedFiles,
  currentSystem,
  gitHasChanges,
  run,
  writeOutput
} from "coolheadedCi/process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { readFile } from "node:fs/promises";

function directDependencyVersions(lock: unknown): Readonly<Record<string, string>> {
  if (!isRecord(lock) || !isRecord(lock["workspaces"]) || !isRecord(lock["packages"])) {
    throw new TypeError("Invalid Bun lockfile");
  }

  const root = lock["workspaces"][""];
  if (!isRecord(root)) {
    throw new TypeError("Missing root workspace in Bun lockfile");
  }
  const versions: Record<string, string> = {};
  for (const kind of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const dependencies = root[kind];
    for (const name of isRecord(dependencies) ? Object.keys(dependencies) : []) {
      const entry = lock["packages"][name];
      const resolution: unknown = Array.isArray(entry) ? entry[0] : undefined;
      if (typeof resolution !== "string") {
        throw new TypeError(`Missing Bun lockfile resolution: ${name}`);
      }
      versions[name] = resolution.slice(resolution.lastIndexOf("@") + 1);
    }
  }

  return versions;
}

function versionChanges(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
): string {
  const changes: string[] = [];
  for (const [specifier, version] of Object.entries(after)) {
    const oldVersion = before[specifier];
    if (oldVersion !== version) {
      changes.push(`${specifier}: ${oldVersion ?? "missing"} -> ${version}`);
    }
  }

  return changes.join("\n");
}

async function runBunDependencyUpdate(
  runner: CommandRunner,
  lockFilePath = "bun.lock",
  snapshotFilePath = BUN_SNAPSHOT_HASH_FILE_PATH
): Promise<void> {
  const before = directDependencyVersions(Bun.JSONC.parse(await readFile(lockFilePath, "utf8")));
  await run(runner, ["bun", "update", "--lockfile-only", "--ignore-scripts"], { capture: false });
  const lockChanged = await gitHasChanges(runner, [lockFilePath, "package.json"]);
  await updateBunSnapshotHash(await currentSystem(runner), runner, snapshotFilePath);

  if (!lockChanged && !(await gitHasChanges(runner, [snapshotFilePath]))) {
    await writeOutput("updated", "false");
    return;
  }

  assertOnlyChangedFiles(
    await changedFiles(runner),
    (file: string): boolean =>
      file === "package.json" || file === lockFilePath || file === snapshotFilePath
  );
  const after = directDependencyVersions(Bun.JSONC.parse(await readFile(lockFilePath, "utf8")));
  await writeOutput("updated", "true");
  await writeOutput("newVersion", "Bun dependencies");
  await writeOutput("changelog", versionChanges(before, after));
}

async function main(): Promise<void> {
  await runBunDependencyUpdate(bunCommandRunner);
}

if (import.meta.main) {
  void main();
}

export { directDependencyVersions, runBunDependencyUpdate, versionChanges };
