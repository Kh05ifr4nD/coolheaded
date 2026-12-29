import { checkMatrix, checksFromInput } from "./impact.ts";
import { createR2ConfigFromEnv, createR2ObjectStore } from "coolheadedCache/objectStore.ts";
import { inventory, traceClosure } from "coolheadedCache/plan.ts";
import {
  narinfoHashFromKey,
  pinKey,
  runConcurrent,
  validatePinRecord
} from "coolheadedCache/r2.ts";
import type { ObjectStore } from "coolheadedCache/types.ts";
import { SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { loadIndex } from "coolheadedCache/gc.ts";
import { packageOutputs } from "coolheadedCache/outputs.ts";
import { writeOutput } from "./process.ts";

type PinReader = Pick<ObjectStore, "readText">;

// Each verified pin is an independent receipt, even after a partially failed batch.
async function unpublished(
  system: string,
  outputs: Awaited<ReturnType<typeof packageOutputs>>,
  store: PinReader,
  snapshot?: ReturnType<typeof inventory>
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
        !roots.every((root): boolean => published.has(root)) ||
        (snapshot !== undefined && "error" in traceClosure(pin.rootHashes, snapshot))
      ) {
        return [name];
      }
      return [];
    }
  );
  return pending.flat().toSorted();
}

async function audit(
  store: Pick<ObjectStore, "list" | "readText">
): Promise<ReturnType<typeof inventory>> {
  const objects = await store.list();
  const metadata = objects.filter(({ key }) => narinfoHashFromKey(key) !== null);
  const { currentIndex } = await loadIndex(store, metadata);
  return inventory(
    metadata,
    currentIndex,
    objects.filter(({ key }) => key.startsWith("nar/"))
  );
}

async function planCache(): Promise<void> {
  const all = Bun.env["ACTIVATE_ALL_CHECKS"] === "true";
  const requested = all ? [] : checksFromInput(Bun.env["CHECKS"]);
  const store = all || requested.length > 0 ? null : createR2ObjectStore(createR2ConfigFromEnv());
  const snapshot =
    store !== null && Bun.env["GITHUB_EVENT_NAME"] !== "push" ? await audit(store) : undefined;
  const targets = Object.fromEntries(
    await Promise.all(
      SYSTEM_TARGETS.map(async ({ system }): Promise<readonly [string, readonly string[]]> => {
        const outputs = await packageOutputs(system);
        return [
          system,
          store === null
            ? Object.keys(outputs)
            : await unpublished(system, outputs, store, snapshot)
        ];
      })
    )
  );
  const include = checkMatrix(targets, requested);
  await writeOutput("hasTargets", String(include.length > 0));
  await writeOutput("matrix", JSON.stringify({ include }));
}

if (import.meta.main) {
  void planCache();
}

export { audit, unpublished };
