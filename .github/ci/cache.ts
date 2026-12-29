import { availableChecksBySystem, checkDrvPathsBySystem, checksFromInput } from "./impact.ts";
import { createR2ConfigFromEnv, createR2ObjectStore } from "coolheadedCache/objectStore.ts";
import { pinKey, runConcurrent, validatePinRecord } from "coolheadedCache/r2.ts";
import type { ObjectStore } from "coolheadedCache/types.ts";
import { SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { packageOutputs } from "coolheadedCache/outputs.ts";
import { writeOutput } from "./process.ts";

type Targets = Readonly<Record<string, readonly string[]>>;
type CacheLane = Readonly<{ checks: string; runner: string; system: string }>;
type PinReader = Pick<ObjectStore, "readText">;

// Each verified pin is an independent receipt, even after a partially failed batch.
async function unpublished(
  system: string,
  outputs: Awaited<ReturnType<typeof packageOutputs>>,
  store: PinReader
): Promise<readonly string[]> {
  const pending = await runConcurrent(
    Object.entries(outputs),
    16,
    async ([name, roots]: readonly [string, readonly string[]]): Promise<string[]> => {
      const key = pinKey("coolheaded", system, name);
      const text = await store.readText(key);
      if (text === null) {
        return [name];
      }
      const pin = validatePinRecord(JSON.parse(text), key);
      if (pin.repo !== "coolheaded" || pin.system !== system || pin.package !== name) {
        throw new Error(`Mismatched pin identity: ${key}`);
      }
      const published = new Set(pin.rootStorePaths);
      if (
        !pin.closureVerified ||
        roots.length !== published.size ||
        !roots.every((root): boolean => published.has(root))
      ) {
        return [name];
      }
      return [];
    }
  );
  return pending.flat().toSorted();
}

function cacheMatrix(targets: Targets, requested: readonly string[]): readonly CacheLane[] {
  const available = new Set(Object.values(targets).flat());
  const missing = requested.filter((name): boolean => !available.has(name));
  if (missing.length > 0) {
    throw new Error(`Unknown checks: ${missing.join(", ")}`);
  }
  return SYSTEM_TARGETS.flatMap(({ runner, system }): readonly CacheLane[] => {
    const names = (targets[system] ?? []).filter(
      (name) => requested.length === 0 || requested.includes(name)
    );
    return names.length === 0 ? [] : [{ checks: names.toSorted().join(" "), runner, system }];
  });
}

async function pendingPackages(store: PinReader): Promise<Targets> {
  return Object.fromEntries(
    await Promise.all(
      SYSTEM_TARGETS.map(async ({ system }): Promise<readonly [string, readonly string[]]> => [
        system,
        await unpublished(system, await packageOutputs(system), store)
      ])
    )
  );
}

async function planCache(): Promise<void> {
  const all = Bun.env["ACTIVATE_ALL_CHECKS"] === "true";
  const requested = all ? [] : checksFromInput(Bun.env["CHECKS"]);
  const targets =
    all || requested.length > 0
      ? availableChecksBySystem(await checkDrvPathsBySystem(".", bunCommandRunner))
      : await pendingPackages(createR2ObjectStore(createR2ConfigFromEnv()));
  const include = cacheMatrix(targets, requested);
  await writeOutput("hasTargets", String(include.length > 0));
  await writeOutput("matrix", JSON.stringify({ include }));
}

if (import.meta.main) {
  void planCache();
}

export { cacheMatrix, unpublished };
