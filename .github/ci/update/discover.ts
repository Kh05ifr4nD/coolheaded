#!/usr/bin/env bun
import { readJson, writeOutput } from "coolheadedCi/process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import type { UpdateLane } from "coolheadedCi/model.ts";
import type { VersionSchemeName } from "coolheaded/core/version.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { discoverPackage } from "./discover/package.ts";
import { flakeInputUpdates } from "./discover/flakeInput.ts";

interface DiscoverySelection {
  readonly bunDependencies: boolean;
  readonly flakeInputNames: readonly string[] | null;
  readonly flakeInputs: boolean;
  readonly packageNames: readonly string[] | null;
  readonly packages: boolean;
}

type DiscoveryAction =
  | Readonly<{ readonly kind: "bunDependencies" }>
  | Readonly<{ readonly kind: "flakeInput"; readonly names: readonly string[] | null }>
  | Readonly<{ readonly kind: "package"; readonly names: readonly string[] | null }>;

interface DiscoveryState {
  readonly flakeInputLanes: readonly Readonly<{
    readonly currentVersion: string;
    readonly name: string;
  }>[];
  readonly includeBunDependencies: boolean;
  readonly packageLanes: readonly Readonly<{
    readonly currentVersion: string;
    readonly name: string;
    readonly versionScheme: VersionSchemeName;
  }>[];
}

function enabled(name: string): boolean {
  return Bun.env[name] !== "false";
}

function filteredNames(name: string): readonly string[] | null {
  const value = Bun.env[name]?.trim();
  return value === undefined || value.length === 0 ? null : value.split(/\s+/u);
}

function discoveryPlan(selection: Readonly<DiscoverySelection>): readonly DiscoveryAction[] {
  return [
    ...(selection.packages
      ? ([{ kind: "package", names: selection.packageNames }] satisfies DiscoveryAction[])
      : []),
    ...(selection.flakeInputs
      ? ([{ kind: "flakeInput", names: selection.flakeInputNames }] satisfies DiscoveryAction[])
      : []),
    ...(selection.bunDependencies
      ? ([{ kind: "bunDependencies" }] satisfies DiscoveryAction[])
      : [])
  ];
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
  plan: readonly DiscoveryAction[],
  runner: CommandRunner
): Promise<readonly UpdateLane[]> {
  async function applyActions(
    remaining: readonly DiscoveryAction[],
    state: Readonly<DiscoveryState>
  ): Promise<Readonly<DiscoveryState>> {
    const [action, ...rest] = remaining;
    if (action === undefined) {
      return state;
    }
    if (action.kind === "package") {
      return applyActions(rest, {
        ...state,
        packageLanes: await discoverPackage(runner, action.names)
      });
    }
    if (action.kind === "flakeInput") {
      return applyActions(rest, {
        ...state,
        flakeInputLanes: flakeInputUpdates(await readJson("flake.lock"), action.names)
      });
    }
    return applyActions(rest, { ...state, includeBunDependencies: true });
  }
  const state = await applyActions(plan, {
    flakeInputLanes: [],
    includeBunDependencies: false,
    packageLanes: []
  });
  return updateLanes(state.packageLanes, state.flakeInputLanes, state.includeBunDependencies);
}

async function main(): Promise<void> {
  const include = await discoverUpdateLanes(
    discoveryPlan({
      bunDependencies: enabled("UPDATE_BUN_DEPENDENCIES"),
      flakeInputNames: filteredNames("INPUTS"),
      flakeInputs: enabled("UPDATE_FLAKE_INPUTS"),
      packageNames: filteredNames("PACKAGES"),
      packages: enabled("UPDATE_PACKAGES")
    }),
    bunCommandRunner
  );
  await writeOutput("matrix", JSON.stringify({ include }));
  await writeOutput("hasUpdates", String(include.length > 0));
}

if (import.meta.main) {
  void main();
}

export { discoverUpdateLanes, discoveryPlan, updateLanes };
export type { DiscoveryAction, DiscoverySelection };
