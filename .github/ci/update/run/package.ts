#!/usr/bin/env bun
import {
  assertOnlyChangedFiles,
  changedFiles,
  gitHasChanges,
  run,
  writeOutput
} from "coolheadedCi/process.ts";
import { semverVersionScheme, versionSchemeFromName } from "coolheaded/core/version.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { UpdateError } from "coolheaded/core/updateScript.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { discoverPackage } from "coolheadedCi/update/discover/package.ts";

type VersionScheme = ReturnType<typeof versionSchemeFromName>;

function assertVersionAdvanced(
  name: string,
  currentVersion: string | undefined,
  newVersion: string,
  versionScheme: VersionScheme = semverVersionScheme
): void {
  if (!versionScheme.isValid(newVersion)) {
    throw new UpdateError(`${name} produced invalid ${versionScheme.description}: ${newVersion}`);
  }

  if (currentVersion !== undefined && currentVersion.length > 0) {
    if (!versionScheme.isValid(currentVersion)) {
      throw new UpdateError(
        `${name} has invalid current ${versionScheme.description}: ${currentVersion}`
      );
    }

    if (versionScheme.compare(currentVersion, newVersion) >= 0) {
      throw new UpdateError(
        `${name} produced package changes without a version advance: ${currentVersion} -> ${newVersion}`
      );
    }
  }
}

async function runPackage(
  name: string,
  runner: CommandRunner,
  version?: string,
  currentVersion = Bun.env["CURRENT_VERSION"],
  versionScheme: VersionScheme = semverVersionScheme
): Promise<void> {
  await run(
    runner,
    ["bun", "run", `packages/${name}/update.ts`, ...(version === undefined ? [] : [version])],
    { capture: false }
  );
  if (!(await gitHasChanges(runner))) {
    await writeOutput("updated", "false");
    return;
  }

  const files = await changedFiles(runner);
  assertOnlyChangedFiles(files, (file: string): boolean => file.startsWith(`packages/${name}/`));
  const [metadata] = await discoverPackage(runner, [name]);
  if (metadata === undefined) {
    throw new UpdateError(`Missing updated package: ${name}`);
  }
  const { currentVersion: newVersion, changelog } = metadata;
  assertVersionAdvanced(name, currentVersion, newVersion, versionScheme);
  await writeOutput("updated", "true");
  await writeOutput("newVersion", newVersion);
  await writeOutput("changelog", changelog ?? "");
}

async function main(args: readonly string[]): Promise<void> {
  const [name, version] = args;
  if (name === undefined || name.length === 0) {
    throw new Error("Usage: package.ts <name> [version]");
  }

  await runPackage(
    name,
    bunCommandRunner,
    version,
    undefined,
    versionSchemeFromName(Bun.env["VERSION_SCHEME"])
  );
}

if (import.meta.main) {
  void main(Bun.argv.slice(2));
}

export { assertVersionAdvanced, runPackage };
