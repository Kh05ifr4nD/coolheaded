import type { GcPlan, GcPlanInput, R2ObjectInfo } from "./types.ts";

import { narinfoHashFromKey } from "./r2.ts";

function failClosed(message: string): never {
  throw new Error(`Fail-closed abort: ${message}`);
}

function assertPinsPresent(input: GcPlanInput): void {
  if (
    !input.allowEmptyPins &&
    input.pins.length === 0 &&
    (input.narinfoObjects.length > 0 || input.narObjects.length > 0)
  ) {
    failClosed(`found cached objects but 0 pin files under _gc/pins/`);
  }
}

function buildReachability(input: GcPlanInput): {
  liveHashes: ReadonlySet<string>;
  liveNarKeys: ReadonlySet<string>;
} {
  const { graceMs, narObjects, narinfoIndex, narinfoObjects, nowMs, pins, retentionMs } = input;
  const narinfoByHash = new Map<string, R2ObjectInfo>();
  for (const object of narinfoObjects) {
    const hash = narinfoHashFromKey(object.key);
    if (hash !== null) {
      narinfoByHash.set(hash, object);
    }
  }
  const narKeys = new Set(narObjects.map((object) => object.key));
  const liveHashes = new Set<string>();
  const queue: string[] = [];
  let queueIndex = 0;
  function enqueue(hash: string): void {
    if (!liveHashes.has(hash)) {
      liveHashes.add(hash);
      queue.push(hash);
    }
  }

  for (const pin of pins) {
    for (const rootHash of pin.rootHashes) {
      const key = `${rootHash}.narinfo`;
      if (!narinfoByHash.has(rootHash)) {
        failClosed(
          `pinned root ${key} for ${pin.repo}.${pin.system}.${pin.package} is missing from R2`
        );
      }
      enqueue(rootHash);
    }
  }
  const retentionCutoff = nowMs - retentionMs;
  for (const [hash, object] of narinfoByHash) {
    if (object.lastModifiedMs >= retentionCutoff) {
      enqueue(hash);
    }
  }

  const liveNarKeys = new Set<string>();
  while (queueIndex < queue.length) {
    const hash = queue[queueIndex];
    queueIndex += 1;
    if (hash !== undefined) {
      const key = `${hash}.narinfo`;
      const entry = narinfoIndex[key];
      if (!entry) {
        failClosed(`missing parsed index entry for live ${key}`);
      }
      if (!entry.url.startsWith("nar/") || !narKeys.has(entry.url)) {
        failClosed(`NAR object ${entry.url} referenced by live ${key} is missing from R2`);
      }
      liveNarKeys.add(entry.url);
      for (const refHash of entry.references) {
        if (!narinfoByHash.has(refHash)) {
          failClosed(`referenced .narinfo ${refHash}.narinfo from live ${key} is missing from R2`);
        }
        enqueue(refHash);
      }
    }
  }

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

export { computeGcPlan };
