import type { ObjectStore, R2Config } from "./types.ts";
import { createR2ConfigFromEnv, createR2ObjectStore, requireEnv } from "./objectStore.ts";
import { extractStoreHash, parseNarinfo, pinKey, runConcurrent } from "./r2.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { packageOutputs, storePaths } from "./outputs.ts";
import { run, writeStdout } from "coolheadedCi/process.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { isRecord } from "coolheaded/core/record.ts";
import nodePath from "node:path";
import { tmpdir } from "node:os";

const CACHE_INFO = "StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n";
const IO_CONCURRENCY = 16;
const KEY_MODE = 0o600;
type Store = Pick<ObjectStore, "exists" | "readText" | "writeText">;
type PackageOutputs = Awaited<ReturnType<typeof packageOutputs>>;
type Publication = Readonly<{ gitRev: string; outputs: PackageOutputs; system: string }>;

async function copyClosure(config: R2Config, roots: readonly string[]): Promise<void> {
  const directory = await mkdtemp(nodePath.join(tmpdir(), "coolheaded-cache-"));
  const key = nodePath.join(directory, "signing.sec");
  try {
    await writeFile(key, `${requireEnv("NIX_SIGNING_PRIVATE_KEY")}\n`, { mode: KEY_MODE });
    const destination = `s3://${config.bucket}?endpoint=${config.endpoint}&region=auto&compression=zstd&parallel-compression=true&secret-key=${key}`;
    await run(bunCommandRunner, ["nix", "copy", "--to", destination, ...roots], {
      capture: false,
      env: {
        AWS_ACCESS_KEY_ID: config.accessKeyId,
        AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
        AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
        AWS_SECRET_ACCESS_KEY: config.secretAccessKey
      }
    });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

function closureReferences(value: unknown): PackageOutputs {
  if (!isRecord(value)) {
    throw new TypeError("Expected a Nix closure");
  }
  const closure: Record<string, readonly string[]> = {};
  for (const [path, info] of Object.entries(value)) {
    extractStoreHash(path);
    if (!isRecord(info)) {
      throw new TypeError(`Invalid Nix metadata for ${path}`);
    }
    closure[path] = storePaths(info["references"]);
  }
  return closure;
}

// All edges must agree with the locally built closure before any pin becomes visible.
async function verifyAndPin(
  store: Store,
  publication: Publication,
  closure: PackageOutputs
): Promise<void> {
  const { gitRev, outputs, system } = publication;
  for (const path of Object.values(outputs).flat()) {
    if (!Object.hasOwn(closure, path)) {
      throw new Error(`Missing root in Nix closure: ${path}`);
    }
  }
  await runConcurrent(
    Object.entries(closure),
    IO_CONCURRENCY,
    async ([path, refs]: readonly [string, readonly string[]]): Promise<void> => {
      const key = `${extractStoreHash(path)}.narinfo`;
      const text = await store.readText(key);
      if (text === null) {
        throw new Error(`Missing cache metadata: ${key}`);
      }
      const info = parseNarinfo(text, key);
      const expected = new Set(refs.map((ref) => extractStoreHash(ref)));
      if (
        info.storePath !== path ||
        refs.some((ref) => !Object.hasOwn(closure, ref)) ||
        info.references.length !== expected.size ||
        new Set(info.references).size !== expected.size ||
        info.references.some((ref) => !expected.has(ref))
      ) {
        throw new Error(`Inconsistent reference graph: ${key}`);
      }
      if (!(await store.exists(info.url))) {
        throw new Error(`Missing cache data: ${info.url}`);
      }
    }
  );

  const updatedAt = new Date().toISOString();
  await runConcurrent(
    Object.entries(outputs),
    IO_CONCURRENCY,
    async ([name, roots]: readonly [string, readonly string[]]): Promise<void> => {
      const pin = {
        closureVerified: true,
        gitRev,
        package: name,
        repo: "coolheaded",
        rootHashes: roots.map((path) => extractStoreHash(path)),
        rootStorePaths: roots,
        schemaVersion: 1,
        system,
        updatedAt
      };
      await store.writeText(
        pinKey(pin.repo, system, name),
        `${JSON.stringify(pin)}\n`,
        "application/json"
      );
    }
  );
}

async function publishCache(): Promise<void> {
  const system = requireEnv("TARGET_SYSTEM");
  const checks = new Set(requireEnv("ACTIVATED_CHECKS").split(/\s+/u));
  const outputs = Object.fromEntries(
    Object.entries(await packageOutputs(system)).filter(
      ([name]: readonly [string, readonly string[]]) => checks.has(name)
    )
  );
  const roots = [...new Set(Object.values(outputs).flat())];
  if (roots.length === 0) {
    return;
  }
  const gitRev = requireEnv("GIT_REV");
  const result = await run(bunCommandRunner, [
    "nix",
    "path-info",
    "--json",
    "--json-format",
    "1",
    "-r",
    ...roots
  ]);
  const closure = closureReferences(JSON.parse(result.stdout));
  const config = createR2ConfigFromEnv();
  const store = createR2ObjectStore(config);
  if ((await store.readText("nix-cache-info")) !== CACHE_INFO) {
    await store.writeText("nix-cache-info", CACHE_INFO);
  }
  await copyClosure(config, roots);
  await verifyAndPin(store, { gitRev, outputs, system }, closure);
  await writeStdout(
    JSON.stringify({ packages: Object.keys(outputs), paths: Object.keys(closure).length, system })
  );
}

if (import.meta.main) {
  void publishCache();
}

export { closureReferences, verifyAndPin };
