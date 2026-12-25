import type { GcPlan, GcPlanInput, R2ObjectInfo, TombstoneMap } from "./types.ts";
import { compareLex, narinfoHashFromKey } from "./nixCache.ts";

interface ReachabilityResult {
  readonly deadNarinfoKeys: readonly string[];
  readonly liveNarKeySet: Readonly<Record<string, true>>;
  readonly liveNarCount: number;
  readonly liveNarinfoCount: number;
}

function computeReachability(input: GcPlanInput): ReachabilityResult {
  const narinfoByHash = new Map<string, R2ObjectInfo>();
  for (const obj of input.narinfoObjects) {
    const hash = narinfoHashFromKey(obj.key);
    if (hash !== null) {
      narinfoByHash.set(hash, obj);
    }
  }

  const liveNarinfoHashes = new Set<string>();
  const queue: string[] = [];

  function enqueue(hash: string): void {
    if (!liveNarinfoHashes.has(hash)) {
      liveNarinfoHashes.add(hash);
      queue.push(hash);
    }
  }

  for (const pin of input.pins) {
    for (const rootHash of pin.rootHashes) {
      const rootKey = `${rootHash}.narinfo`;
      if (!narinfoByHash.has(rootHash) || input.narinfoIndex[rootKey] === undefined) {
        throw new Error(
          `Fail-closed abort: pinned root ${rootKey} for ${pin.repo}.${pin.system}.${pin.package} is missing from R2`
        );
      }
      enqueue(rootHash);
    }
  }

  const retentionCutoff = input.nowMs - input.retentionMs;
  for (const [hash, obj] of narinfoByHash) {
    if (obj.lastModifiedMs >= retentionCutoff) {
      enqueue(hash);
    }
  }

  const liveNarKeys = new Set<string>();
  let head = 0;
  while (head < queue.length) {
    const hash = queue[head];
    head += 1;
    if (hash !== undefined) {
      const key = `${hash}.narinfo`;
      const entry = input.narinfoIndex[key];
      if (entry === undefined) {
        throw new Error(`Fail-closed abort: missing parsed index entry for live ${key}`);
      }
      if (entry.url.length === 0) {
        throw new Error(`Fail-closed abort: empty NAR URL for live ${key}`);
      }
      liveNarKeys.add(entry.url);

      for (const refHash of entry.references) {
        if (narinfoByHash.has(refHash)) {
          enqueue(refHash);
        }
      }
    }
  }

  const graceCutoff = input.nowMs - input.graceMs;
  for (const nar of input.narObjects) {
    if (nar.lastModifiedMs >= graceCutoff) {
      liveNarKeys.add(nar.key);
    }
  }

  const deadNarinfoKeys: string[] = [];
  for (const [hash, obj] of narinfoByHash) {
    if (!liveNarinfoHashes.has(hash)) {
      deadNarinfoKeys.push(obj.key);
    }
  }
  deadNarinfoKeys.sort(compareLex);

  const liveNarKeySet: Record<string, true> = {};
  for (const key of liveNarKeys) {
    liveNarKeySet[key] = true;
  }

  return {
    deadNarinfoKeys,
    liveNarCount: liveNarKeys.size,
    liveNarKeySet,
    liveNarinfoCount: liveNarinfoHashes.size
  };
}

function partitionDeadNars(
  narObjects: readonly R2ObjectInfo[],
  liveNarKeySet: Readonly<Record<string, true>>,
  previousTombstones: TombstoneMap,
  nowMs: number,
  graceMs: number
): {
  readonly narsToDelete: readonly string[];
  readonly nextTombstones: TombstoneMap;
  readonly tombstonedNarCount: number;
} {
  const nowIso = new Date(nowMs).toISOString();
  const tombstoneEntries: [string, string][] = [];
  const narsToDelete: string[] = [];

  for (const nar of narObjects) {
    if (liveNarKeySet[nar.key] !== true) {
      const markedAt = previousTombstones[nar.key];
      const markedAtMs = markedAt === undefined ? Number.NaN : Date.parse(markedAt);
      if (markedAt !== undefined && Number.isFinite(markedAtMs) && markedAtMs <= nowMs) {
        if (nowMs - markedAtMs >= graceMs) {
          narsToDelete.push(nar.key);
        } else {
          tombstoneEntries.push([nar.key, markedAt]);
        }
      } else {
        tombstoneEntries.push([nar.key, nowIso]);
      }
    }
  }

  narsToDelete.sort(compareLex);
  tombstoneEntries.sort(
    ([left]: readonly [string, string], [right]: readonly [string, string]): number =>
      compareLex(left, right)
  );
  const nextTombstones: Record<string, string> = {};
  for (const [key, timestamp] of tombstoneEntries) {
    nextTombstones[key] = timestamp;
  }

  return {
    narsToDelete,
    nextTombstones,
    tombstonedNarCount: tombstoneEntries.length
  };
}

function computeGcPlan(input: GcPlanInput): GcPlan {
  if (!input.allowEmptyPins && input.pins.length === 0 && input.narinfoObjects.length > 0) {
    throw new Error(
      `Fail-closed abort: found ${input.narinfoObjects.length} .narinfo objects but 0 pin files under _gc/pins/`
    );
  }

  const { deadNarinfoKeys, liveNarCount, liveNarKeySet, liveNarinfoCount } =
    computeReachability(input);

  const { narsToDelete, nextTombstones, tombstonedNarCount } = partitionDeadNars(
    input.narObjects,
    liveNarKeySet,
    input.previousTombstones,
    input.nowMs,
    input.graceMs
  );

  return {
    deadNarinfoKeys,
    liveNarCount,
    liveNarinfoCount,
    narsToDelete,
    nextTombstones,
    tombstonedNarCount
  };
}

export { computeGcPlan };
export type { GcPlan, GcPlanInput } from "./types.ts";
