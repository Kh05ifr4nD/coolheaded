import {
  PIN_SCHEMA_VERSION,
  createPinRecord,
  extractStoreHash,
  hasValidNixCacheInfo,
  narinfoHashFromKey,
  parseNarinfo,
  parseNarinfoIndex,
  parsePinRecord,
  parseTombstones,
  pinKeyFor,
  serializeCanonicalJson
} from "coolheadedCache/nixCache.ts";
import { assertEquals, assertThrows } from "coolheadedTestSupport/assert.ts";
import { assertProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { describe, test } from "bun:test";
import type { NarinfoIndexEntry } from "coolheadedCache/types.ts";
import fc from "fast-check";

const FILE = "tests/pure/cache/nixCache.test.ts";
const MIN_TIMESTAMP_MS = Date.parse("2020-01-01T00:00:00.000Z");
const MAX_TIMESTAMP_MS = Date.parse("2035-01-01T00:00:00.000Z");
const STORE_HASH_ARBITRARY = fc.stringMatching(/^[0-9a-z]{32}$/u);
const PKG_NAME_ARBITRARY = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,24}$/u);
const IDENTIFIER_ARBITRARY = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,16}$/u);
const GIT_REV_ARBITRARY = fc.stringMatching(/^[0-9a-f]{7,40}$/u);
const SUBPATH_ARBITRARY = fc.option(fc.stringMatching(/^\/[a-z0-9/_-]{1,20}$/u), { nil: "" });
const HASH_AND_NAME_ARBITRARY = fc.tuple(STORE_HASH_ARBITRARY, PKG_NAME_ARBITRARY);
const REF_LIST_ARBITRARY = fc.array(HASH_AND_NAME_ARBITRARY, { maxLength: 6 });
const ROOT_LIST_ARBITRARY = fc.array(HASH_AND_NAME_ARBITRARY, { maxLength: 4, minLength: 1 });
const ISO_TIMESTAMP_ARBITRARY = fc
  .integer({ max: MAX_TIMESTAMP_MS, min: MIN_TIMESTAMP_MS })
  .map((ms: number): string => new Date(ms).toISOString());
const HASH_LIST_ARBITRARY = fc.array(STORE_HASH_ARBITRARY, { maxLength: 4 });
const INDEX_ENTRY_TUPLE_ARBITRARY = fc.tuple(
  STORE_HASH_ARBITRARY,
  HASH_LIST_ARBITRARY,
  ISO_TIMESTAMP_ARBITRARY
);
const INDEX_ENTRIES_ARBITRARY = fc.array(INDEX_ENTRY_TUPLE_ARBITRARY, { maxLength: 8 });

describe("nixCache wire codecs and parsers", (): void => {
  const hashExtractName = "extractStoreHash and narinfoHashFromKey round-trip valid hashes";
  test(hashExtractName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, hashExtractName),
      fc.property(
        STORE_HASH_ARBITRARY,
        PKG_NAME_ARBITRARY,
        SUBPATH_ARBITRARY,
        (hash: string, name: string, subpath: string): void => {
          assertEquals(extractStoreHash(`/nix/store/${hash}-${name}${subpath}`), hash);
          assertEquals(narinfoHashFromKey(`${hash}.narinfo`), hash);
          assertEquals(narinfoHashFromKey(`nar/${hash}.nar.zst`), null);
        }
      )
    );
  });

  const narinfoRoundTripName = "parseNarinfo extracts URL, StorePath, and all References";
  test(narinfoRoundTripName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, narinfoRoundTripName),
      fc.property(
        STORE_HASH_ARBITRARY,
        PKG_NAME_ARBITRARY,
        REF_LIST_ARBITRARY,
        (hash: string, name: string, refs: readonly (readonly [string, string])[]): void => {
          const url = `nar/${hash}.nar.zst`;
          const storePath = `/nix/store/${hash}-${name}`;
          const refLine = refs
            .map(([refHash, refName]: readonly [string, string]): string => `${refHash}-${refName}`)
            .join(" ");
          const body = [
            `StorePath: ${storePath}`,
            `URL: ${url}`,
            "Compression: zstd",
            ...(refs.length > 0 ? [`References: ${refLine}`] : [])
          ].join("\n");

          const parsed = parseNarinfo(body, `${hash}.narinfo`);
          assertEquals(parsed.url, url);
          assertEquals(parsed.storePath, storePath);
          assertEquals(
            parsed.references,
            refs.map(([refHash]: readonly [string, string]): string => refHash)
          );
        }
      )
    );
  });

  const pinRoundTripName = "createPinRecord and parsePinRecord round-trip canonically";
  test(pinRoundTripName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, pinRoundTripName),
      fc.property(
        IDENTIFIER_ARBITRARY,
        IDENTIFIER_ARBITRARY,
        PKG_NAME_ARBITRARY,
        GIT_REV_ARBITRARY,
        ISO_TIMESTAMP_ARBITRARY,
        ROOT_LIST_ARBITRARY,
        (
          repo: string,
          system: string,
          pkg: string,
          gitRev: string,
          updatedAt: string,
          roots: readonly (readonly [string, string])[]
        ): void => {
          const rootStorePaths = roots.map(
            ([hash, name]: readonly [string, string]): string => `/nix/store/${hash}-${name}`
          );
          const created = createPinRecord({
            gitRev,
            package: pkg,
            repo,
            rootStorePaths,
            system,
            updatedAt
          });
          assertEquals(created.schemaVersion, PIN_SCHEMA_VERSION);
          assertEquals(
            pinKeyFor(repo, system, pkg),
            `_gc/pins/${repo}.${system}.${pkg}.latest.json`
          );

          const serialized = serializeCanonicalJson({ ...created }, 2);
          const parsed = parsePinRecord(serialized, pinKeyFor(repo, system, pkg));
          assertEquals(parsed, created);
          assertEquals(serializeCanonicalJson({ ...parsed }, 2), serialized);
        }
      )
    );
  });

  const indexAndTombstonesName =
    "parseNarinfoIndex and parseTombstones round-trip and canonical serialization is idempotent";
  test(indexAndTombstonesName, (): void => {
    assertProperty(
      defineReplayTarget(FILE, indexAndTombstonesName),
      fc.property(
        INDEX_ENTRIES_ARBITRARY,
        (entries: readonly (readonly [string, readonly string[], string])[]): void => {
          const rawIndex: Record<string, NarinfoIndexEntry> = {};
          const rawTombstones: Record<string, string> = {};
          for (const [hash, refs, timestamp] of entries) {
            rawIndex[`${hash}.narinfo`] = {
              eTag: `"etag-${hash}"`,
              references: refs,
              url: `nar/${hash}.nar.zst`
            };
            rawTombstones[`nar/${hash}.nar.zst`] = timestamp;
          }

          const indexJson = serializeCanonicalJson(rawIndex);
          const parsedIndex = parseNarinfoIndex(indexJson);
          assertEquals(parsedIndex.ok, true);
          if (parsedIndex.ok) {
            assertEquals(serializeCanonicalJson(parsedIndex.index), indexJson);
          }

          const tombstonesJson = serializeCanonicalJson(rawTombstones, 2);
          const parsedTombstones = parseTombstones(tombstonesJson);
          assertEquals(serializeCanonicalJson(parsedTombstones, 2), tombstonesJson);
        }
      )
    );
  });

  test("rejects malformed pins, tombstones, narinfos, and corrupted index entries", (): void => {
    assertThrows(
      (): void => {
        parsePinRecord("not json", "bad.json");
      },
      Error,
      "Fail-closed abort"
    );
    assertThrows(
      (): void => {
        parsePinRecord(JSON.stringify({ schemaVersion: 2 }), "v2.json");
      },
      Error,
      "Fail-closed abort"
    );
    assertThrows(
      (): void => {
        parseTombstones(JSON.stringify({ "nar/a.nar.zst": "not-a-date" }));
      },
      Error,
      "Fail-closed abort"
    );
    assertThrows(
      (): void => {
        parseTombstones("[]");
      },
      Error,
      "Fail-closed abort"
    );
    assertThrows(
      (): void => {
        parseNarinfo("StorePath: /nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-a\n");
      },
      Error,
      "Missing URL"
    );

    assertEquals(parseNarinfoIndex("{broken").ok, false);
    assertEquals(parseNarinfoIndex("[]").ok, false);
    assertEquals(
      parseNarinfoIndex(
        JSON.stringify({ "a.narinfo": { eTag: '"1"', references: ["bad"], url: "nar/a" } })
      ).ok,
      false
    );
    assertEquals(
      hasValidNixCacheInfo("StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n"),
      true
    );
    assertEquals(hasValidNixCacheInfo("StoreDir: /nix/store\n"), false);
  });
});
