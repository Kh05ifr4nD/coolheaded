import type { GcPlan, GcPlanInput, NarinfoIndexEntry, R2ObjectInfo } from "./types.ts";

import { narinfoHashFromKey } from "./r2.ts";

function failClosed(message: string): never {
  throw new Error(`Fail-closed abort: ${message}`);
}

function assertPinsPresent(input: GcPlanInput): void {
  if (input.pins.length === 0 && (input.narinfoObjects.length > 0 || input.narObjects.length > 0)) {
    failClosed(`found cached objects but 0 pin files under _gc/pins/`);
  }
}

interface Inventory {
  readonly metadata: Pick<ReadonlyMap<string, NarinfoIndexEntry | undefined>, "get" | "has">;
  readonly sizes: Pick<ReadonlyMap<string, number>, "get" | "has">;
}

function inventory(
  objects: readonly R2ObjectInfo[],
  index: Readonly<Record<string, NarinfoIndexEntry>>,
  archives: readonly R2ObjectInfo[]
): Inventory {
  const metadata = new Map<string, NarinfoIndexEntry | undefined>();
  for (const { key } of objects) {
    const hash = narinfoHashFromKey(key);
    if (hash !== null) {
      metadata.set(hash, index[key]);
    }
  }
  return { metadata, sizes: new Map(archives.map(({ key, size }) => [key, size])) };
}

// Set iteration visits newly added dependencies exactly once, including cycles.
function traceClosure(
  roots: readonly string[],
  { metadata, sizes }: Inventory
): { error: string } | { liveHashes: Set<string>; liveNarKeys: Set<string> } {
  const liveHashes = new Set(roots);
  const liveNarKeys = new Set<string>();
  for (const hash of liveHashes) {
    const entry = metadata.get(hash);
    if (entry === undefined) {
      return { error: `missing parsed index entry for live ${hash}.narinfo` };
    }
    if (!entry.url.startsWith("nar/") || !sizes.has(entry.url)) {
      return {
        error: `NAR object ${entry.url} referenced by live ${hash}.narinfo is missing from R2`
      };
    }
    if (sizes.get(entry.url) !== entry.fileSize) {
      return { error: `NAR object ${entry.url} has incorrect size for ${hash}.narinfo` };
    }
    liveNarKeys.add(entry.url);
    for (const ref of entry.references) {
      if (!metadata.has(ref)) {
        return {
          error: `referenced .narinfo ${ref}.narinfo from live ${hash}.narinfo is missing from R2`
        };
      }
      liveHashes.add(ref);
    }
  }
  return { liveHashes, liveNarKeys };
}

function buildReachability(input: GcPlanInput): {
  liveHashes: ReadonlySet<string>;
  liveNarKeys: ReadonlySet<string>;
} {
  const { graceMs, narObjects, narinfoIndex, narinfoObjects, nowMs, pins, retentionMs } = input;
  const snapshot = inventory(narinfoObjects, narinfoIndex, narObjects);
  const roots: string[] = [];
  for (const pin of pins) {
    for (const hash of pin.rootHashes) {
      if (!snapshot.metadata.has(hash)) {
        failClosed(
          `pinned root ${hash}.narinfo for ${pin.repo}.${pin.system}.${pin.package} is missing from R2`
        );
      }
      roots.push(hash);
    }
  }
  for (const object of narinfoObjects) {
    const hash = narinfoHashFromKey(object.key);
    if (hash !== null && object.lastModifiedMs >= nowMs - retentionMs) {
      roots.push(hash);
    }
  }
  const result = traceClosure(roots, snapshot);
  if ("error" in result) {
    failClosed(result.error);
  }
  const { liveHashes, liveNarKeys } = result;
  const graceCutoff = nowMs - graceMs;
  for (const object of narObjects) {
    if (object.lastModifiedMs >= graceCutoff) {
      liveNarKeys.add(object.key);
    }
  }
  return { liveHashes, liveNarKeys };
}

function computeNarDeletes(
  input: GcPlanInput,
  isLive: (key: string) => boolean
): Pick<GcPlan, "narsToDelete" | "nextTombstones"> {
  const { graceMs, narObjects, nowMs, previousTombstones } = input;
  const nextTombstones: Record<string, string> = {};
  const narsToDelete: string[] = [];
  for (const object of narObjects) {
    if (!isLive(object.key)) {
      const markedAt = previousTombstones[object.key];
      const markedAtMs = markedAt === undefined ? Number.NaN : Date.parse(markedAt);
      if (Number.isFinite(markedAtMs) && nowMs - Math.min(markedAtMs, nowMs) >= graceMs) {
        narsToDelete.push(object.key);
      } else {
        nextTombstones[object.key] = Number.isFinite(markedAtMs)
          ? new Date(Math.min(markedAtMs, nowMs)).toISOString()
          : new Date(nowMs).toISOString();
      }
    }
  }
  return { narsToDelete: narsToDelete.toSorted(), nextTombstones };
}

function computeGcPlan(input: GcPlanInput): GcPlan {
  assertPinsPresent(input);
  const { liveHashes, liveNarKeys } = buildReachability(input);
  const deadNarinfoKeys = input.narinfoObjects
    .filter((object) => {
      const hash = narinfoHashFromKey(object.key);
      return hash !== null && !liveHashes.has(hash);
    })
    .map((object) => object.key)
    .toSorted();
  const { narsToDelete, nextTombstones } = computeNarDeletes(input, (key) => liveNarKeys.has(key));
  return {
    deadNarinfoKeys,
    liveNarCount: liveNarKeys.size,
    liveNarinfoCount: liveHashes.size,
    narsToDelete,
    nextTombstones,
    tombstonedNarCount: Object.keys(nextTombstones).length
  };
}

export { buildReachability, computeGcPlan, inventory, traceClosure };
