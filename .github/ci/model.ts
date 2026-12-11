import type { VersionSchemeName } from "coolheaded/core/version.ts";

const BUN_SNAPSHOT_CHECK = "bunDependencies";

type ActivatedCheckKind = "bunSnapshot" | "package";
type UpdateLaneKind = "bunDependencies" | "flakeInput" | "package";

interface ActivatedCheck {
  readonly kind: ActivatedCheckKind;
  readonly name: string;
  readonly runner: string;
  readonly system: string;
}

interface UpdateLane {
  readonly currentVersion: string;
  readonly kind: UpdateLaneKind;
  readonly name: string;
  readonly versionScheme?: VersionSchemeName;
}

function activatedCheckKind(name: string): ActivatedCheckKind {
  return name === BUN_SNAPSHOT_CHECK ? "bunSnapshot" : "package";
}

function activatedCheck(name: string, runner: string, system: string): ActivatedCheck {
  return {
    kind: activatedCheckKind(name),
    name,
    runner,
    system
  };
}

export { BUN_SNAPSHOT_CHECK, activatedCheck, activatedCheckKind };
export type { ActivatedCheck, ActivatedCheckKind, UpdateLane, UpdateLaneKind };
