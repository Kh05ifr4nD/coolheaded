import { describe, expect, test } from "bun:test";
import {
  computeGcPlan,
  extractStoreHash,
  parseNarinfo,
  type PinRecord,
  type R2ObjectInfo
} from "./r2.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const NOW = Date.parse("2026-11-30T04:00:00Z");

const H_PIN = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const H_DEP = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const H_RECENT = "cccccccccccccccccccccccccccccccc";
const H_RECENT_DEP = "dddddddddddddddddddddddddddddddd";
const H_EXPIRED = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const H_UPSTREAM = "ffffffffffffffffffffffffffffffff";

function obj(key: string, ageMs: number, size = 100): R2ObjectInfo {
  return {
    eTag: `"etag-${key}"`,
    key,
    lastModifiedMs: NOW - ageMs,
    size
  };
}

function pin(rootHash: string, pkg = "harmonyOs-sans"): PinRecord {
  return {
    gitRev: "f7b8fc1",
    package: pkg,
    repo: "coolheaded",
    rootHashes: [rootHash],
    rootStorePaths: [`/nix/store/${rootHash}-${pkg}`],
    schemaVersion: 1,
    system: "aarch64-darwin",
    updatedAt: new Date(NOW - 90 * DAY_MS).toISOString()
  };
}

describe("parseNarinfo & extractStoreHash", () => {
  test("parses URL and References cleanly", () => {
    const parsed = parseNarinfo(
      [
        `StorePath: /nix/store/${H_PIN}-pkg`,
        "URL: nar/abc123.nar.zst",
        "Compression: zstd",
        `References: ${H_DEP}-dep ${H_UPSTREAM}-glibc`
      ].join("\n")
    );
    expect(parsed.url).toBe("nar/abc123.nar.zst");
    expect(parsed.references).toEqual([H_DEP, H_UPSTREAM]);
    expect(extractStoreHash(`/nix/store/${H_PIN}-pkg`)).toBe(H_PIN);
  });
});

describe("computeGcPlan", () => {
  test("protects 90-day-old pinned closure, 21-day recent closure, and tombstones dead NARs for 24h", () => {
    const narinfoObjects = [
      obj(`${H_PIN}.narinfo`, 90 * DAY_MS),
      obj(`${H_DEP}.narinfo`, 90 * DAY_MS),
      obj(`${H_RECENT}.narinfo`, 10 * DAY_MS),
      obj(`${H_RECENT_DEP}.narinfo`, 40 * DAY_MS),
      obj(`${H_EXPIRED}.narinfo`, 30 * DAY_MS)
    ];
    const narObjects = [
      obj("nar/pin.nar.zst", 90 * DAY_MS),
      obj("nar/dep.nar.zst", 90 * DAY_MS),
      obj("nar/recent.nar.zst", 10 * DAY_MS),
      obj("nar/recent-dep.nar.zst", 40 * DAY_MS),
      obj("nar/expired.nar.zst", 30 * DAY_MS),
      obj("nar/inflight.nar.zst", 2 * HOUR_MS),
      obj("nar/matured-orphan.nar.zst", 40 * DAY_MS)
    ];
    const narinfoIndex = {
      [`${H_PIN}.narinfo`]: {
        eTag: '"1"',
        references: [H_DEP, H_UPSTREAM],
        url: "nar/pin.nar.zst"
      },
      [`${H_DEP}.narinfo`]: { eTag: '"2"', references: [], url: "nar/dep.nar.zst" },
      [`${H_RECENT}.narinfo`]: {
        eTag: '"3"',
        references: [H_RECENT_DEP],
        url: "nar/recent.nar.zst"
      },
      [`${H_RECENT_DEP}.narinfo`]: { eTag: '"4"', references: [], url: "nar/recent-dep.nar.zst" },
      [`${H_EXPIRED}.narinfo`]: { eTag: '"5"', references: [], url: "nar/expired.nar.zst" }
    };

    const plan = computeGcPlan({
      allowEmptyPins: false,
      graceMs: 24 * HOUR_MS,
      narObjects,
      narinfoIndex,
      narinfoObjects,
      nowMs: NOW,
      pins: [pin(H_PIN)],
      previousTombstones: {
        "nar/matured-orphan.nar.zst": new Date(NOW - 25 * HOUR_MS).toISOString(),
        "nar/pin.nar.zst": new Date(NOW - 48 * HOUR_MS).toISOString()
      },
      retentionMs: 21 * DAY_MS
    });

    // Dead narinfo deleted immediately; pinned & recent closures preserved
    expect(plan.deadNarinfoKeys).toEqual([`${H_EXPIRED}.narinfo`]);
    expect(plan.liveNarinfoCount).toBe(4);
    // Matured orphan NAR deleted; freshly dead NAR tombstoned (not deleted yet); in-flight NAR protected
    expect(plan.narsToDelete).toEqual(["nar/matured-orphan.nar.zst"]);
    expect(Object.keys(plan.nextTombstones)).toEqual(["nar/expired.nar.zst"]);
    // Revived pin NAR dropped from tombstones
    expect(plan.nextTombstones["nar/pin.nar.zst"]).toBeUndefined();
  });

  test("aborts fail-closed when a pinned root .narinfo is missing", () => {
    expect(() =>
      computeGcPlan({
        allowEmptyPins: false,
        graceMs: 24 * HOUR_MS,
        narObjects: [],
        narinfoIndex: {},
        narinfoObjects: [obj(`${H_RECENT}.narinfo`, 1 * DAY_MS)],
        nowMs: NOW,
        pins: [pin(H_PIN)],
        previousTombstones: {},
        retentionMs: 21 * DAY_MS
      })
    ).toThrow(/Fail-closed abort/);
  });

  test("aborts fail-closed when 0 pins exist with non-empty cache", () => {
    expect(() =>
      computeGcPlan({
        allowEmptyPins: false,
        graceMs: 24 * HOUR_MS,
        narObjects: [],
        narinfoIndex: {
          [`${H_RECENT}.narinfo`]: { eTag: '"1"', references: [], url: "nar/x.nar.zst" }
        },
        narinfoObjects: [obj(`${H_RECENT}.narinfo`, 1 * DAY_MS)],
        nowMs: NOW,
        pins: [],
        previousTombstones: {},
        retentionMs: 21 * DAY_MS
      })
    ).toThrow(/Fail-closed abort/);
  });
});
