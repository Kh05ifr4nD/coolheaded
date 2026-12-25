import type {
  CreatePinInput,
  JsonValue,
  NarinfoIndexEntry,
  NarinfoIndexParseResult,
  ParsedNarinfo,
  PinRecord,
  TombstoneMap
} from "./types.ts";

const NIX_CACHE_INFO_KEY = "nix-cache-info";
const NIX_CACHE_INFO_CONTENT = "StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n";
const INDEX_KEY = "_gc/index.json";
const TOMBSTONES_KEY = "_gc/tombstones.json";
const PIN_PREFIX = "_gc/pins/";
const PIN_SCHEMA_VERSION = 1;
const STORE_PREFIX = "/nix/store/";

const STORE_HASH_RE = /^[0-9a-z]{32}$/u;
const NARINFO_KEY_RE = /^(?<hash>[0-9a-z]{32})\.narinfo$/u;
const LINE_SPLIT_RE = /\r?\n/u;
const WHITESPACE_SPLIT_RE = /\s+/u;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareLex(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function hasValidNixCacheInfo(text: string): boolean {
  return text.includes("WantMassQuery: 1") && text.includes("Priority:");
}

function extractStoreHash(storePath: string): string {
  if (!storePath.startsWith(STORE_PREFIX)) {
    throw new Error(`Expected /nix/store/... path, got: ${storePath}`);
  }
  const rest = storePath.slice(STORE_PREFIX.length);
  const slashIndex = rest.indexOf("/");
  const entry = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  const dashIndex = entry.indexOf("-");
  const hash = dashIndex === -1 ? entry : entry.slice(0, dashIndex);
  if (!STORE_HASH_RE.test(hash)) {
    throw new Error(`Invalid Nix store hash extracted from ${storePath}: ${hash}`);
  }
  return hash;
}

function narinfoHashFromKey(key: string): string | null {
  const match = NARINFO_KEY_RE.exec(key);
  return match?.groups?.["hash"] ?? null;
}

function parseReferencesField(value: string, label: string): readonly string[] {
  const references: string[] = [];
  for (const token of value.split(WHITESPACE_SPLIT_RE)) {
    const dashIndex = token.indexOf("-");
    const hash = dashIndex === -1 ? token : token.slice(0, dashIndex);
    if (!STORE_HASH_RE.test(hash)) {
      throw new Error(`Invalid reference hash in ${label}: ${token}`);
    }
    references.push(hash);
  }
  return references;
}

function parseNarinfo(text: string, label = "narinfo"): ParsedNarinfo {
  let url = "";
  let storePath = "";
  const references: string[] = [];

  for (const rawLine of text.split(LINE_SPLIT_RE)) {
    const line = rawLine.trim();
    const colon = line.indexOf(":");
    if (line.length > 0 && colon !== -1) {
      const field = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();

      if (field === "URL") {
        url = value;
      } else if (field === "StorePath") {
        storePath = value;
      } else if (field === "References" && value.length > 0) {
        references.push(...parseReferencesField(value, label));
      }
    }
  }

  if (url.length === 0) {
    throw new Error(`Missing URL field in ${label}`);
  }

  return { references, storePath, url };
}

function pinKeyFor(repo: string, system: string, pkg: string): string {
  return `${PIN_PREFIX}${repo}.${system}.${pkg}.latest.json`;
}

function requireNonEmptyString(value: unknown, field: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`Fail-closed abort: ${label} missing non-empty string field ${field}`);
  }
  return value;
}

function parseJsonObjectStrict(rawJson: string, label: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed)) {
      throw new TypeError(`Fail-closed abort: ${label} must be a JSON object`);
    }
    return parsed;
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith("Fail-closed abort:")) {
      throw error;
    }
    throw new Error(`Fail-closed abort: invalid JSON in ${label}: ${String(error)}`, {
      cause: error
    });
  }
}

function createPinRecord(input: CreatePinInput): PinRecord {
  const repo = requireNonEmptyString(input.repo, "repo", "pin input");
  const system = requireNonEmptyString(input.system, "system", "pin input");
  const pkg = requireNonEmptyString(input.package, "package", "pin input");
  const gitRev = requireNonEmptyString(input.gitRev, "gitRev", "pin input");
  const updatedAt = requireNonEmptyString(input.updatedAt, "updatedAt", "pin input");
  if (input.rootStorePaths.length === 0) {
    throw new Error("Fail-closed abort: pin input must contain non-empty rootStorePaths");
  }
  const rootStorePaths: string[] = [];
  const rootHashes: string[] = [];
  for (const storePath of input.rootStorePaths) {
    rootHashes.push(extractStoreHash(storePath));
    rootStorePaths.push(storePath);
  }
  return {
    gitRev,
    package: pkg,
    repo,
    rootHashes,
    rootStorePaths,
    schemaVersion: PIN_SCHEMA_VERSION,
    system,
    updatedAt
  };
}

function parsePinRecord(rawJson: string, label: string): PinRecord {
  const parsed = parseJsonObjectStrict(rawJson, label);
  if (parsed["schemaVersion"] !== PIN_SCHEMA_VERSION) {
    throw new Error(
      `Fail-closed abort: unsupported pin schemaVersion in ${label}: ${String(parsed["schemaVersion"])}`
    );
  }

  const repo = requireNonEmptyString(parsed["repo"], "repo", label);
  const system = requireNonEmptyString(parsed["system"], "system", label);
  const pkg = requireNonEmptyString(parsed["package"], "package", label);
  const gitRev = requireNonEmptyString(parsed["gitRev"], "gitRev", label);
  const updatedAt = requireNonEmptyString(parsed["updatedAt"], "updatedAt", label);

  const rawRootHashes = parsed["rootHashes"];
  if (!Array.isArray(rawRootHashes) || rawRootHashes.length === 0) {
    throw new Error(`Fail-closed abort: pin file ${label} must contain non-empty rootHashes`);
  }
  const rootHashes: string[] = [];
  for (const hash of rawRootHashes) {
    if (typeof hash !== "string" || !STORE_HASH_RE.test(hash)) {
      throw new TypeError(
        `Fail-closed abort: pin file ${label} contains invalid rootHash: ${String(hash)}`
      );
    }
    rootHashes.push(hash);
  }

  const rawRootStorePaths = parsed["rootStorePaths"];
  if (!Array.isArray(rawRootStorePaths) || rawRootStorePaths.length === 0) {
    throw new Error(`Fail-closed abort: pin file ${label} must contain non-empty rootStorePaths`);
  }
  const rootStorePaths: string[] = [];
  for (const storePath of rawRootStorePaths) {
    if (typeof storePath !== "string" || !storePath.startsWith(STORE_PREFIX)) {
      throw new TypeError(
        `Fail-closed abort: pin file ${label} contains invalid rootStorePath: ${String(storePath)}`
      );
    }
    rootStorePaths.push(storePath);
  }

  return {
    gitRev,
    package: pkg,
    repo,
    rootHashes,
    rootStorePaths,
    schemaVersion: PIN_SCHEMA_VERSION,
    system,
    updatedAt
  };
}

function parseNarinfoIndexEntry(value: unknown): NarinfoIndexEntry | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const { eTag, references: rawReferences, url } = value;
  if (typeof eTag !== "string" || typeof url !== "string" || url.length === 0) {
    return null;
  }
  if (!Array.isArray(rawReferences)) {
    return null;
  }
  const references: string[] = [];
  for (const ref of rawReferences) {
    if (typeof ref !== "string" || !STORE_HASH_RE.test(ref)) {
      return null;
    }
    references.push(ref);
  }
  return { eTag, references, url };
}

function parseNarinfoIndex(rawJson: string): NarinfoIndexParseResult {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed)) {
      return { ok: false, reason: "index must be a JSON object" };
    }

    const index: Record<string, NarinfoIndexEntry> = {};
    for (const key of Object.keys(parsed).toSorted(compareLex)) {
      const entry = parseNarinfoIndexEntry(parsed[key]);
      if (entry === null) {
        return { ok: false, reason: `invalid index entry for ${key}` };
      }
      index[key] = entry;
    }

    return { index, ok: true };
  } catch (error: unknown) {
    return { ok: false, reason: `invalid JSON: ${String(error)}` };
  }
}

function parseTombstones(rawJson: string, label = TOMBSTONES_KEY): TombstoneMap {
  const parsed = parseJsonObjectStrict(rawJson, label);

  const tombstones: Record<string, string> = {};
  for (const key of Object.keys(parsed).toSorted(compareLex)) {
    const value = parsed[key];
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
      throw new TypeError(
        `Fail-closed abort: ${label} contains invalid timestamp for ${key}: ${String(value)}`
      );
    }
    tombstones[key] = value;
  }
  return tombstones;
}

function canonicalizeValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown): JsonValue => canonicalizeValue(item));
  }
  if (isPlainRecord(value)) {
    const sorted: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).toSorted(compareLex)) {
      const child = value[key];
      if (child !== undefined) {
        sorted[key] = canonicalizeValue(child);
      }
    }
    return sorted;
  }
  throw new TypeError(`Cannot canonicalize unsupported JSON value: ${typeof value}`);
}

function serializeCanonicalJson(
  record: Readonly<Record<string, unknown>>,
  indent?: number
): string {
  const canonical = canonicalizeValue(record);
  const serialized =
    indent === undefined ? JSON.stringify(canonical) : JSON.stringify(canonical, null, indent);
  return `${serialized}\n`;
}

export {
  INDEX_KEY,
  NIX_CACHE_INFO_CONTENT,
  NIX_CACHE_INFO_KEY,
  PIN_PREFIX,
  PIN_SCHEMA_VERSION,
  TOMBSTONES_KEY,
  compareLex,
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
};
export type {
  CreatePinInput,
  JsonValue,
  NarinfoIndex,
  NarinfoIndexEntry,
  NarinfoIndexParseResult,
  ParsedNarinfo,
  PinRecord,
  TombstoneMap
} from "./types.ts";
