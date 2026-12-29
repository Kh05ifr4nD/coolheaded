#!/usr/bin/env bun
import { readJson, writeOutput } from "coolheadedCi/process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import type { VersionSchemeName } from "coolheaded/core/version.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { discoverPackage } from "./discover/package.ts";
import { flakeInputUpdates } from "./discover/flakeInput.ts";

interface UpdateLane {
  readonly currentVersion: string;
  readonly kind: "bunDependencies" | "flakeInput" | "package";
  readonly name: string;
  readonly versionScheme?: VersionSchemeName;
}

interface DiscoverySelection {
  readonly bunDependencies: boolean;
  readonly flakeInputNames: readonly string[] | null;
  readonly flakeInputs: boolean;
  readonly packageNames: readonly string[] | null;
  readonly packages: boolean;
}

function enabled(name: string): boolean {
  return Bun.env[name] !== "false";
}

function filteredNames(name: string): readonly string[] | null {
  const value = Bun.env[name]?.trim();
  return value === undefined || value.length === 0 ? null : value.split(/\s+/u);
}

function updateLanes(
  packageLanes: readonly Readonly<{
    readonly currentVersion: string;
    readonly name: string;
    readonly versionScheme: VersionSchemeName;
  }>[],
  flakeInputLanes: readonly Readonly<{ readonly currentVersion: string; readonly name: string }>[],
  includeBunDependencies: boolean
): readonly UpdateLane[] {
  const updates = [
    ...packageLanes.map((item): UpdateLane => ({
      currentVersion: item.currentVersion,
      kind: "package",
      name: item.name,
      versionScheme: item.versionScheme
    })),
    ...flakeInputLanes.map((item): UpdateLane => ({
      currentVersion: item.currentVersion,
      kind: "flakeInput",
      name: item.name
    })),
    ...(includeBunDependencies
      ? ([
          { currentVersion: "bun.lock", kind: "bunDependencies", name: "bunDependencies" }
        ] satisfies [UpdateLane])
      : [])
  ];

  return updates.toSorted((left: UpdateLane, right: UpdateLane): number =>
    left.kind === right.kind
      ? left.name.localeCompare(right.name)
      : left.kind.localeCompare(right.kind)
  );
}

async function discoverUpdateLanes(
  selection: Readonly<DiscoverySelection>,
  runner: CommandRunner
): Promise<readonly UpdateLane[]> {
  const packageLanes = selection.packages
    ? await discoverPackage(runner, selection.packageNames)
    : [];
  const flakeInputLanes = selection.flakeInputs
    ? flakeInputUpdates(await readJson("flake.lock"), selection.flakeInputNames)
    : [];
  return updateLanes(packageLanes, flakeInputLanes, selection.bunDependencies);
}

async function main(): Promise<void> {
  const include = await discoverUpdateLanes(
    {
      bunDependencies: enabled("UPDATE_BUN_DEPENDENCIES"),
      flakeInputNames: filteredNames("INPUTS"),
      flakeInputs: enabled("UPDATE_FLAKE_INPUTS"),
      packageNames: filteredNames("PACKAGES"),
      packages: enabled("UPDATE_PACKAGES")
    },
    bunCommandRunner
  );
  await writeOutput("matrix", JSON.stringify({ include }));
  await writeOutput("hasUpdates", String(include.length > 0));
}

if (import.meta.main) {
  void main();
}

export { discoverUpdateLanes, updateLanes };
export type { DiscoverySelection };
