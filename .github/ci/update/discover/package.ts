import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import type { VersionSchemeName } from "coolheaded/core/version.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { run } from "coolheadedCi/process.ts";

interface MatrixItem {
  readonly changelog?: string;
  readonly currentVersion: string;
  readonly name: string;
  readonly versionScheme: VersionSchemeName;
}

const NIX_EXPR = `
systems:
let
  packages = builtins.foldl' (all: platform: all // platform) {} (builtins.attrValues systems);
in builtins.mapAttrs (_: pkg:
  if pkg ? version && pkg ? passthru.updateScript then {
    inherit (pkg) version;
    versionScheme = pkg.passthru.updateVersionScheme or "semver";
    changelog = pkg.meta.changelog or "";
  } else null
) packages
`;

function isVersionSchemeName(value: unknown): value is VersionSchemeName {
  return value === "calendar" || value === "semver";
}

function packageUpdates(value: unknown): readonly MatrixItem[] {
  if (!isRecord(value)) {
    throw new Error("Invalid package discovery JSON");
  }

  return Object.entries(value)
    .flatMap((entry: readonly [string, unknown]): readonly MatrixItem[] => {
      const [name, item] = entry;
      if (!isRecord(item)) {
        return [];
      }
      const { version: currentVersion, versionScheme } = item;
      if (typeof currentVersion !== "string") {
        return [];
      }
      if (!isVersionSchemeName(versionScheme)) {
        throw new Error(`Invalid version scheme for package ${name}`);
      }
      const { changelog } = item;
      return [
        {
          ...(typeof changelog === "string" ? { changelog } : {}),
          currentVersion,
          name,
          versionScheme
        }
      ];
    })
    .toSorted((left: Readonly<MatrixItem>, right: Readonly<MatrixItem>): number =>
      left.name.localeCompare(right.name)
    );
}

async function discoverPackage(
  runner: CommandRunner,
  filter: readonly string[] | null
): Promise<readonly MatrixItem[]> {
  const result = await run(runner, ["nix", "eval", "--json", ".#packages", "--apply", NIX_EXPR]);
  const updates = packageUpdates(JSON.parse(result.stdout));
  return filter === null ? updates : updates.filter((item) => filter.includes(item.name));
}

export { NIX_EXPR, discoverPackage, packageUpdates };
export type { MatrixItem };
