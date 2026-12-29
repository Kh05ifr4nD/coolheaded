import type { ObjectStore, R2Config } from "./types.ts";
import { createR2ConfigFromEnv, createR2ObjectStore, requireEnv } from "./objectStore.ts";
import { extractStoreHash, parseNarinfo, pinKey, runConcurrent } from "./r2.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { packageOutputs, storePaths } from "./outputs.ts";
import { run, writeStdout } from "coolheadedCi/process.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { isRecord } from "coolheaded/core/record.ts";
import nodePath from "node:path";
import { tmpdir } from "node:os";

const CACHE_INFO = "StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n";
const IO_CONCURRENCY = 16;
const KEY_MODE = 0o600;
type Store = Pick<ObjectStore, "readText" | "size" | "writeText">;
type RepairStore = Store & Pick<ObjectStore, "writeFile">;
type PackageOutputs = Awaited<ReturnType<typeof packageOutputs>>;
type Publication = Readonly<{ gitRev: string; outputs: PackageOutputs; system: string }>;

function metadataKey(path: string): string {
  return `${extractStoreHash(path)}.narinfo`;
}

// Nix skips existing narinfo even with --repair. Seed only direct references so
// --no-recursive can regenerate the affected paths in a fresh binary cache.
async function repairPaths(
  store: RepairStore,
  closure: PackageOutputs,
  paths: readonly string[],
  directory: string,
  options: string
): Promise<void> {
  const references = new Set(paths.flatMap((path) => closure[path] ?? []));
  for (const path of paths) {
    references.delete(path);
  }
  await runConcurrent([...references], IO_CONCURRENCY, async (ref): Promise<void> => {
    const key = metadataKey(ref);
    const text = await store.readText(key);
    if (text === null) {
      throw new Error(`Missing repair dependency: ${key}`);
    }
    await writeFile(nodePath.join(directory, key), text);
  });
  const destination = `file://${directory}?${options}`;
  await run(bunCommandRunner, ["nix", "copy", "--no-recursive", "--to", destination, ...paths], {
    capture: false
  });
  await runConcurrent(paths, IO_CONCURRENCY, async (path): Promise<void> => {
    const key = metadataKey(path);
    const text = await readFile(nodePath.join(directory, key), "utf8");
    const info = parseNarinfo(text, key);
    if ((await store.size(info.url)) !== info.fileSize) {
      await store.writeFile(info.url, nodePath.join(directory, info.url));
    }
    await store.writeText(key, text);
  });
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

async function missingPaths(store: Store, closure: PackageOutputs): Promise<string[]> {
  const missing = await runConcurrent(
    Object.entries(closure),
    IO_CONCURRENCY,
    async ([path, refs]: readonly [string, readonly string[]]): Promise<string[]> => {
      const key = metadataKey(path);
      if (refs.some((ref) => !Object.hasOwn(closure, ref))) {
        throw new Error(`Incomplete Nix closure: ${path}`);
      }
      const text = await store.readText(key);
      if (text === null) {
        return [path];
      }
      const info = parseNarinfo(text, key);
      const expected = new Set(refs.map((ref) => extractStoreHash(ref)));
      if (
        info.storePath !== path ||
        info.references.length !== expected.size ||
        new Set(info.references).size !== expected.size ||
        info.references.some((ref) => !expected.has(ref))
      ) {
        throw new Error(`Inconsistent reference graph: ${key}`);
      }
      return (await store.size(info.url)) === info.fileSize ? [] : [path];
    }
  );
  return missing.flat();
}

// All edges must agree with the locally built closure before any pin becomes visible.
async function verifyAndPin(
  store: Store,
  publication: Publication,
  closure: PackageOutputs,
  repair?: (paths: readonly string[]) => Promise<void>
): Promise<void> {
  const { gitRev, outputs, system } = publication;
  for (const path of Object.values(outputs).flat()) {
    if (!Object.hasOwn(closure, path)) {
      throw new Error(`Missing root in Nix closure: ${path}`);
    }
  }
  let missing = await missingPaths(store, closure);
  if (missing.length > 0 && repair !== undefined) {
    await repair(missing);
    missing = await missingPaths(store, closure);
  }
  if (missing.length > 0) {
    throw new Error(`Incomplete cache paths: ${missing.join(", ")}`);
  }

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

async function copyAndPin(
  config: R2Config,
  store: RepairStore,
  roots: readonly string[],
  publication: Publication,
  closure: PackageOutputs
): Promise<void> {
  const directory = await mkdtemp(nodePath.join(tmpdir(), "coolheaded-cache-"));
  const key = nodePath.join(directory, "signing.sec");
  try {
    await writeFile(key, `${requireEnv("NIX_SIGNING_PRIVATE_KEY")}\n`, { mode: KEY_MODE });
    const options = `compression=zstd&parallel-compression=true&secret-key=${key}`;
    const destination = `s3://${config.bucket}?endpoint=${config.endpoint}&region=auto&${options}`;
    await run(bunCommandRunner, ["nix", "copy", "--to", destination, ...roots], {
      capture: false,
      env: {
        AWS_ACCESS_KEY_ID: config.accessKeyId,
        AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
        AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
        AWS_SECRET_ACCESS_KEY: config.secretAccessKey
      }
    });
    await verifyAndPin(store, publication, closure, (paths) =>
      repairPaths(store, closure, paths, directory, options)
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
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
  await copyAndPin(config, store, roots, { gitRev, outputs, system }, closure);
  await writeStdout(
    JSON.stringify({ packages: Object.keys(outputs), paths: Object.keys(closure).length, system })
  );
}

if (import.meta.main) {
  void publishCache();
}

export { closureReferences, repairPaths, verifyAndPin };
