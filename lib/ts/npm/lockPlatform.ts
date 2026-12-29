import { SUPPORTED_SYSTEMS, SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { isRecord } from "coolheaded/core/record.ts";

type SupportedSystem = (typeof SUPPORTED_SYSTEMS)[number];

type PackageIndex = Readonly<Pick<ReadonlyMap<string, JsonRecord>, "has">>;
type JsonRecord = Readonly<Record<string, unknown>>;

interface NpmPlatform {
  readonly cpu: string;
  readonly os: string;
  readonly system: SupportedSystem;
}

const NODE_MODULES_SEGMENT = "node_modules/";
const LINUX_LIBC = "glibc";
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies"
] as const satisfies readonly string[];
const RESOLVED_DEPENDENCY_FIELDS: readonly string[] = [
  "dependencies",
  "devDependencies",
  "optionalDependencies"
];

const SUPPORTED_NPM_PLATFORMS: readonly NpmPlatform[] = SYSTEM_TARGETS.map(
  ({ npmReleaseTarget, system }): NpmPlatform => {
    const [os = "", cpu = ""] = npmReleaseTarget.split("-");
    return { cpu, os, system };
  }
);

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item: unknown): item is string => typeof item === "string")
    : [];
}

function constraintAllows(constraint: unknown, value: string): boolean {
  const entries = stringList(constraint);
  const allowed = entries.filter((entry: string): boolean => !entry.startsWith("!"));
  return !entries.includes(`!${value}`) && (allowed.length === 0 || allowed.includes(value));
}

function supportsPlatform(entry: JsonRecord, platform: NpmPlatform): boolean {
  return (
    constraintAllows(entry["os"], platform.os) &&
    constraintAllows(entry["cpu"], platform.cpu) &&
    (platform.os !== "linux" || constraintAllows(entry["libc"], LINUX_LIBC))
  );
}

function dependencyNames(entry: JsonRecord): readonly string[] {
  return DEPENDENCY_FIELDS.flatMap((field: string): readonly string[] => {
    const dependencies = entry[field];
    return isRecord(dependencies) ? Object.keys(dependencies) : [];
  });
}

function ancestorPaths(path: string): readonly string[] {
  const ancestors = [path];
  let current = path;
  while (current !== "") {
    const index = current.lastIndexOf(NODE_MODULES_SEGMENT);
    const prefix = index === -1 ? "" : current.slice(0, index);
    current = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
    ancestors.push(current);
  }
  return ancestors;
}

function resolveDependency(entries: PackageIndex, path: string, name: string): string | undefined {
  return ancestorPaths(path)
    .map((base: string): string => `${base}${base === "" ? "" : "/"}${NODE_MODULES_SEGMENT}${name}`)
    .find((candidate: string): boolean => entries.has(candidate));
}

function reachableEntries(entries: readonly (readonly [string, JsonRecord])[]): PackageIndex {
  const available = new Map(entries);
  const reachable = new Set<string>();
  for (const [path, entry] of entries) {
    if (path === "" || entry["inBundle"] === true) {
      reachable.add(path);
    }
  }
  for (const path of reachable) {
    const entry = available.get(path);
    if (entry !== undefined) {
      for (const name of dependencyNames(entry)) {
        const resolved = resolveDependency(available, path, name);
        if (resolved !== undefined) {
          reachable.add(resolved);
        }
      }
    }
  }
  return new Map(
    entries.filter(([path]: readonly [string, JsonRecord]): boolean => reachable.has(path))
  );
}

function supportedLockEntry(
  projections: readonly PackageIndex[],
  path: string,
  entry: JsonRecord
): JsonRecord {
  const result: Record<string, unknown> = { ...entry };
  for (const field of RESOLVED_DEPENDENCY_FIELDS) {
    const dependencies = entry[field];
    if (isRecord(dependencies)) {
      result[field] = Object.fromEntries(
        Object.entries(dependencies).filter(([name]: readonly [string, unknown]): boolean =>
          projections.some(
            (entries: PackageIndex) =>
              entries.has(path) && resolveDependency(entries, path, name) !== undefined
          )
        )
      );
    }
  }
  return result;
}

function supportedPackageLock(
  packageLockText: string,
  systems: readonly SupportedSystem[] = SUPPORTED_SYSTEMS
): string {
  const packageLock: unknown = JSON.parse(packageLockText);
  if (!isRecord(packageLock) || !isRecord(packageLock["packages"])) {
    return packageLockText;
  }
  const platforms = SUPPORTED_NPM_PLATFORMS.filter((target: NpmPlatform): boolean =>
    systems.includes(target.system)
  );
  const entries = Object.entries(packageLock["packages"]).filter(
    (pair: readonly [string, unknown]): pair is [string, JsonRecord] => isRecord(pair[1])
  );
  // Resolve each platform independently: an incompatible nested package may shadow a usable ancestor.
  const projections = platforms.map((platform: NpmPlatform) =>
    reachableEntries(
      entries.filter((pair: readonly [string, JsonRecord]) => supportsPlatform(pair[1], platform))
    )
  );
  const packages: Record<string, JsonRecord> = {};
  for (const [path, entry] of entries) {
    if (projections.some((projection) => projection.has(path))) {
      packages[path] = supportedLockEntry(projections, path, entry);
    }
  }
  return `${JSON.stringify({ ...packageLock, packages }, undefined, 2)}\n`;
}

export { SUPPORTED_NPM_PLATFORMS, supportedPackageLock };
export type { NpmPlatform };
