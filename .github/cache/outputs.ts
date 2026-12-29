import { extractStoreHash, pinKey } from "./r2.ts";
import { SUPPORTED_SYSTEMS } from "coolheaded/system/target.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { run } from "coolheadedCi/process.ts";

type PackageOutputs = Readonly<Record<string, readonly string[]>>;

function storePaths(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new TypeError("Expected an array of store paths");
  }
  return value.map((path: unknown): string => {
    if (typeof path !== "string") {
      throw new TypeError("Expected a store path");
    }
    extractStoreHash(path);
    return path;
  });
}

async function packageOutputs(system: string): Promise<PackageOutputs> {
  const result = await run(bunCommandRunner, [
    "nix",
    "eval",
    "--json",
    `.#packages.${system}`,
    "--apply",
    `builtins.mapAttrs (_: pkg:
      let
        license = pkg.meta.license or [];
        licenses = if builtins.isList license then license else [license];
      in if (pkg.passthru.allowNonCommercialCache or false) || (licenses != [] && builtins.all (l: l.redistributable or false) licenses)
        then map (name: builtins.unsafeDiscardStringContext (builtins.getAttr name pkg).outPath) (pkg.meta.outputsToInstall or pkg.outputs)
        else null)`
  ]);
  const packages: unknown = JSON.parse(result.stdout);
  if (!isRecord(packages)) {
    throw new TypeError(`Expected a package map for ${system}`);
  }
  const outputs: Record<string, readonly string[]> = {};
  for (const [name, roots] of Object.entries(packages)) {
    if (roots !== null) {
      const paths = storePaths(roots);
      if (paths.length === 0 || new Set(paths).size !== paths.length) {
        throw new TypeError(`Invalid output set for ${system}.${name}`);
      }
      outputs[name] = paths;
    }
  }
  return outputs;
}

async function cacheManifest(): Promise<ReadonlyMap<string, readonly string[]>> {
  const systems = await Promise.all(
    SUPPORTED_SYSTEMS.map(async (system) => {
      const outputs = Object.entries(await packageOutputs(system));
      if (outputs.length === 0) {
        throw new Error(`Empty cache manifest for ${system}`);
      }
      return outputs.map(
        ([name, roots]: readonly [string, readonly string[]]) =>
          [pinKey("coolheaded", system, name), roots] as const
      );
    })
  );
  return new Map(systems.flat());
}

export { cacheManifest, packageOutputs, storePaths };
export type { PackageOutputs };
