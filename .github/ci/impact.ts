#!/usr/bin/env bun
import { run, writeOutput, writeStderr } from "./process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { pathToFileURL } from "node:url";
import process from "node:process";

const CHECK_DRV_PATHS_EXPR =
  'checks: builtins.mapAttrs (_: check: builtins.unsafeDiscardStringContext check.drvPath) (builtins.removeAttrs checks [ "pre-commit" "treefmt" ])';

type CheckDrvPaths = Readonly<Record<string, string>>;
type CheckDrvPathsBySystem = Readonly<Record<string, CheckDrvPaths>>;
type SystemTarget = (typeof SYSTEM_TARGETS)[number];
type Targets = Readonly<Record<string, readonly string[]>>;
type CheckLane = Readonly<{ checks: string; runner: string; system: string }>;

type ChangeEvent = Readonly<{
  readonly before?: string;
  readonly name?: string;
}>;

function checksFromInput(value: string | undefined): readonly string[] {
  return [
    ...new Set((value ?? "").split(/\s+/u).filter((name: string): boolean => name.length > 0))
  ].toSorted();
}

function localGitFlakeRef(rev: string): string {
  return `git+${pathToFileURL(process.cwd()).href}?rev=${encodeURIComponent(rev)}`;
}

function selectBaselineRevision(eventName?: string, eventBefore?: string): string {
  if (
    eventName === "push" &&
    eventBefore !== undefined &&
    /^[0-9a-f]{40}$/iu.test(eventBefore) &&
    !/^0{40}$/u.test(eventBefore)
  ) {
    return eventBefore;
  }
  return "HEAD^1";
}

async function checkDrvPaths(
  flakeRef: string,
  system: string,
  runner: CommandRunner
): Promise<CheckDrvPaths> {
  const result = await run(
    runner,
    ["nix", "eval", "--json", `${flakeRef}#checks.${system}`, "--apply", CHECK_DRV_PATHS_EXPR],
    { capture: true }
  );
  const value: unknown = JSON.parse(result.stdout);
  if (!isRecord(value)) {
    throw new TypeError(`Unexpected check drvPath map for ${system}`);
  }

  const entries: [string, string][] = [];
  for (const [name, drvPath] of Object.entries(value)) {
    if (typeof drvPath !== "string") {
      throw new TypeError(`Unexpected drvPath for ${system}.${name}`);
    }
    entries.push([name, drvPath]);
  }

  return Object.fromEntries(entries);
}

async function checkDrvPathsBySystem(
  flakeRef: string,
  runner: CommandRunner
): Promise<CheckDrvPathsBySystem> {
  return Object.fromEntries(
    await Promise.all(
      SYSTEM_TARGETS.map(
        async (target: SystemTarget): Promise<readonly [string, CheckDrvPaths]> => [
          target.system,
          await checkDrvPaths(flakeRef, target.system, runner)
        ]
      )
    )
  );
}

function availableChecksBySystem(
  drvPathsBySystem: CheckDrvPathsBySystem
): Readonly<Record<string, readonly string[]>> {
  return Object.fromEntries(
    Object.entries(drvPathsBySystem).map(
      (entry: readonly [string, CheckDrvPaths]): readonly [string, readonly string[]] => {
        const [system, drvPaths] = entry;
        return [system, Object.keys(drvPaths).toSorted()];
      }
    )
  );
}

function changedDerivationChecks(before: CheckDrvPaths, after: CheckDrvPaths): readonly string[] {
  return Object.keys(after)
    .filter((name: string): boolean => before[name] !== after[name])
    .toSorted();
}

function checkMatrix(targets: Targets, requested: readonly string[] = []): readonly CheckLane[] {
  const available = new Set(Object.values(targets).flat());
  const missing = requested.filter((name): boolean => !available.has(name));
  if (missing.length > 0) {
    throw new Error(`Unknown checks: ${missing.join(", ")}`);
  }
  return SYSTEM_TARGETS.flatMap(({ runner, system }): readonly CheckLane[] => {
    const names = (targets[system] ?? []).filter(
      (name) => requested.length === 0 || requested.includes(name)
    );
    return names.length === 0 ? [] : [{ checks: names.toSorted().join(" "), runner, system }];
  });
}

function changedActivatedChecks(
  before: CheckDrvPathsBySystem,
  after: CheckDrvPathsBySystem
): readonly CheckLane[] {
  const changed = Object.fromEntries(
    SYSTEM_TARGETS.map(({ system }) => [
      system,
      changedDerivationChecks(before[system] ?? {}, after[system] ?? {})
    ])
  );
  return checkMatrix(changed);
}

async function checkedOutBaseChangedChecks(
  currentDrvPathsBySystem: CheckDrvPathsBySystem,
  baselineRevision: string,
  runner: CommandRunner
): Promise<readonly CheckLane[]> {
  try {
    const result = await run(runner, [
      "git",
      "rev-parse",
      "--verify",
      `${baselineRevision}^{commit}`
    ]);
    const baseline = await checkDrvPathsBySystem(localGitFlakeRef(result.stdout.trim()), runner);
    return changedActivatedChecks(baseline, currentDrvPathsBySystem);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    await writeStderr(`Unable to establish baseline, checking all targets. ${reason}`);
    return changedActivatedChecks({}, currentDrvPathsBySystem);
  }
}

function comparesCheckedOutBase(eventName?: string): boolean {
  return eventName === "merge_group" || eventName === "pull_request" || eventName === "push";
}

async function requestedActivatedChecks(
  event: ChangeEvent,
  checksInput: string | undefined,
  activateAllChecks: string | undefined,
  currentDrvPathsBySystem: CheckDrvPathsBySystem,
  runner: CommandRunner
): Promise<readonly CheckLane[]> {
  const explicit = activateAllChecks === "true" ? [] : checksFromInput(checksInput);
  if (activateAllChecks === "true" || explicit.length > 0) {
    return checkMatrix(availableChecksBySystem(currentDrvPathsBySystem), explicit);
  }
  if (comparesCheckedOutBase(event.name)) {
    return await checkedOutBaseChangedChecks(
      currentDrvPathsBySystem,
      selectBaselineRevision(event.name, event.before),
      runner
    );
  }

  return [];
}

async function discoverChangeImpact(runner: CommandRunner): Promise<void> {
  const currentDrvPathsBySystem = await checkDrvPathsBySystem(".", runner);
  const eventName = Bun.env["GITHUB_EVENT_NAME"];
  const eventBefore = Bun.env["GITHUB_EVENT_BEFORE"];
  const event: ChangeEvent = {
    ...(eventBefore === undefined ? {} : { before: eventBefore }),
    ...(eventName === undefined ? {} : { name: eventName })
  };

  const include = await requestedActivatedChecks(
    event,
    Bun.env["CHECKS"],
    Bun.env["ACTIVATE_ALL_CHECKS"],
    currentDrvPathsBySystem,
    runner
  );

  await writeOutput("hasActivatedChecks", String(include.length > 0));
  await writeOutput("matrix", JSON.stringify({ include }));
}

if (import.meta.main) {
  void discoverChangeImpact(bunCommandRunner);
}

export {
  checkMatrix,
  changedActivatedChecks,
  changedDerivationChecks,
  comparesCheckedOutBase,
  checksFromInput,
  requestedActivatedChecks,
  selectBaselineRevision
};
export { SYSTEM_TARGETS } from "coolheaded/system/target.ts";
