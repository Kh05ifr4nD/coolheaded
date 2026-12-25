import {
  DEFAULT_IO_CONCURRENCY,
  createR2ObjectStore,
  readR2ConfigFromEnv,
  requireEnv,
  runAsyncLoop,
  runBounded
} from "./objectStore.ts";
import type { EnvMap, ObjectStore, R2Config } from "./types.ts";
import {
  NIX_CACHE_INFO_CONTENT,
  NIX_CACHE_INFO_KEY,
  compareLex,
  createPinRecord,
  extractStoreHash,
  hasValidNixCacheInfo,
  pinKeyFor,
  serializeCanonicalJson
} from "./nixCache.ts";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { run, writeStdout } from "coolheadedCi/process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import path from "node:path";
import { tmpdir } from "node:os";

const PRIVATE_KEY_FILE_MODE = 0o600;
const LINE_SPLIT_RE = /\r?\n/u;
const WHITESPACE_SPLIT_RE = /\s+/u;

interface PushOptions {
  readonly activatedChecksRaw: string;
  readonly concurrency?: number;
  readonly gitRev: string;
  readonly nowIso?: string;
  readonly r2Config: R2Config;
  readonly repoName: string;
  readonly signingKey: string;
  readonly system: string;
}

interface CopyClosureRequest {
  readonly r2Config: R2Config;
  readonly rootPaths: readonly string[];
  readonly signingKey: string;
}

interface PushDependencies {
  readonly commandRunner: CommandRunner;
  readonly copyClosure: (request: CopyClosureRequest) => Promise<void>;
  readonly store: ObjectStore;
  readonly writeStdout: (text: string) => Promise<void>;
}

interface PushSummary {
  readonly alreadyInR2: number;
  readonly missingInR2: number;
  readonly publishedPackages: readonly string[];
  readonly system: string;
  readonly totalClosurePaths: number;
}

interface RootVerificationEntry {
  readonly exists: boolean;
  readonly hash: string;
  readonly storePath: string;
}

function optionalEnv(name: string, env: EnvMap): string | undefined {
  const value = env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function selectPackagesToPublish(
  allPackages: readonly string[],
  requestedChecks: readonly string[]
): readonly string[] {
  if (requestedChecks.length === 1 && requestedChecks[0] === "__ALL__") {
    return [...new Set(allPackages)].toSorted(compareLex);
  }
  const allPackageSet = new Set(allPackages);
  return [
    ...new Set(requestedChecks.filter((name: string): boolean => allPackageSet.has(name)))
  ].toSorted(compareLex);
}

async function ensureNixCacheInfo(store: ObjectStore): Promise<boolean> {
  const current = await store.getText(NIX_CACHE_INFO_KEY);
  if (current !== null && hasValidNixCacheInfo(current)) {
    return false;
  }
  await store.putText(NIX_CACHE_INFO_KEY, NIX_CACHE_INFO_CONTENT, "text/plain");
  return true;
}

function parsePackageListJson(rawJson: string): readonly string[] {
  const parsed: unknown = JSON.parse(rawJson);
  if (!Array.isArray(parsed)) {
    throw new TypeError("Expected JSON array of package names from nix eval");
  }
  const names: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string" || item.length === 0) {
      throw new TypeError(`Invalid package name in nix eval output: ${String(item)}`);
    }
    names.push(item);
  }
  return names;
}

async function defaultCopyClosure(request: CopyClosureRequest): Promise<void> {
  const { r2Config, rootPaths, signingKey } = request;
  const tempDir = await mkdtemp(path.join(tmpdir(), "nix-cache-key-"));
  const keyFile = path.join(tempDir, "signing.sec");
  try {
    await writeFile(keyFile, `${signingKey.trim()}\n`, { mode: PRIVATE_KEY_FILE_MODE });
    await chmod(keyFile, PRIVATE_KEY_FILE_MODE);

    const dest = `s3://${r2Config.bucket}?endpoint=${r2Config.endpoint}&region=auto&compression=zstd&parallel-compression=true&secret-key=${keyFile}`;
    const copyEnv: Readonly<Record<string, string>> = {
      AWS_ACCESS_KEY_ID: r2Config.accessKeyId,
      AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
      AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
      AWS_SECRET_ACCESS_KEY: r2Config.secretAccessKey
    };

    const command = ["nix", "copy", "--to", dest, ...rootPaths];
    const proc = Bun.spawn(command, {
      env: { ...Bun.env, ...copyEnv },
      stderr: "inherit",
      stdout: "inherit"
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      throw new Error(`Command failed (${exitCode}): ${command.join(" ")}`);
    }
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

async function resolvePackageClosures(
  commandRunner: CommandRunner,
  system: string,
  packagesToPublish: readonly string[]
): Promise<{
  readonly allClosurePaths: readonly string[];
  readonly rootPathsByPackage: ReadonlyMap<string, readonly string[]>;
  readonly rootPathsList: readonly string[];
}> {
  const rootPathsByPackage = new Map<string, readonly string[]>();
  const rootPathSet = new Set<string>();
  const allClosurePaths = new Set<string>();

  let index = 0;
  await runAsyncLoop(async (): Promise<boolean> => {
    const pkg = packagesToPublish[index];
    index += 1;
    if (pkg === undefined) {
      return false;
    }
    const buildResult = await run(commandRunner, [
      "nix",
      "build",
      "--no-link",
      "--print-out-paths",
      `.#packages.${system}.${pkg}`
    ]);
    const outPaths = buildResult.stdout
      .split(LINE_SPLIT_RE)
      .map((line: string): string => line.trim())
      .filter((line: string): boolean => line.length > 0);
    if (outPaths.length === 0) {
      throw new Error(`Package .#packages.${system}.${pkg} produced no store paths`);
    }
    rootPathsByPackage.set(pkg, outPaths);
    for (const storePath of outPaths) {
      rootPathSet.add(storePath);
    }

    const closureResult = await run(commandRunner, ["nix", "path-info", "-r", ...outPaths]);
    for (const line of closureResult.stdout.split(LINE_SPLIT_RE)) {
      const storePath = line.trim();
      if (storePath.length > 0) {
        allClosurePaths.add(storePath);
      }
    }

    return index < packagesToPublish.length;
  });

  return {
    allClosurePaths: [...allClosurePaths].toSorted(compareLex),
    rootPathsByPackage,
    rootPathsList: [...rootPathSet].toSorted(compareLex)
  };
}

async function runPush(deps: PushDependencies, options: PushOptions): Promise<PushSummary> {
  const concurrency = options.concurrency ?? DEFAULT_IO_CONCURRENCY;
  const evalResult = await run(deps.commandRunner, [
    "nix",
    "eval",
    "--json",
    `.#packages.${options.system}`,
    "--apply",
    "builtins.attrNames"
  ]);
  const allPackages = parsePackageListJson(evalResult.stdout);
  const requestedChecks = options.activatedChecksRaw
    .trim()
    .split(WHITESPACE_SPLIT_RE)
    .filter((token: string): boolean => token.length > 0);
  const packagesToPublish = selectPackagesToPublish(allPackages, requestedChecks);

  if (packagesToPublish.length === 0) {
    await deps.writeStdout(
      `No real packages.${options.system}.* outputs in activated checks (${requestedChecks.join(", ") || "none"}); skipping R2 publish.`
    );
    return {
      alreadyInR2: 0,
      missingInR2: 0,
      publishedPackages: [],
      system: options.system,
      totalClosurePaths: 0
    };
  }

  await deps.writeStdout(
    `Publishing ${packagesToPublish.length} packages for ${options.system}: ${packagesToPublish.join(", ")}`
  );

  const { allClosurePaths, rootPathsByPackage, rootPathsList } = await resolvePackageClosures(
    deps.commandRunner,
    options.system,
    packagesToPublish
  );
  await deps.writeStdout(
    `Resolved ${allClosurePaths.length} unique closure store paths across ${packagesToPublish.length} packages.`
  );

  const existenceFlags = await runBounded(
    allClosurePaths,
    concurrency,
    (storePath: string): Promise<boolean> =>
      deps.store.exists(`${extractStoreHash(storePath)}.narinfo`)
  );
  let alreadyInR2 = 0;
  let missingInR2 = 0;
  for (const exists of existenceFlags) {
    if (exists) {
      alreadyInR2 += 1;
    } else {
      missingInR2 += 1;
    }
  }
  await deps.writeStdout(
    `R2 state before upload: missing=${missingInR2}, alreadyInR2=${alreadyInR2}`
  );

  const initializedCacheInfo = await ensureNixCacheInfo(deps.store);
  if (initializedCacheInfo) {
    await deps.writeStdout("Initialized nix-cache-info in R2");
  }

  if (missingInR2 > 0) {
    await deps.writeStdout(
      `Copying complete closures for ${rootPathsList.length} root store paths to R2...`
    );
    await deps.copyClosure({
      r2Config: options.r2Config,
      rootPaths: rootPathsList,
      signingKey: options.signingKey
    });
  }

  const rootVerification = await runBounded(
    rootPathsList,
    concurrency,
    async (storePath: string): Promise<RootVerificationEntry> => {
      const hash = extractStoreHash(storePath);
      const exists = await deps.store.exists(`${hash}.narinfo`);
      return { exists, hash, storePath };
    }
  );
  const missingRoots = rootVerification.filter(
    (entry: RootVerificationEntry): boolean => !entry.exists
  );
  if (missingRoots.length > 0) {
    throw new Error(
      `Post-upload verification failed: missing root .narinfo in R2: ${missingRoots.map((entry: RootVerificationEntry): string => entry.storePath).join(", ")}`
    );
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  await runBounded(packagesToPublish, concurrency, async (pkg: string): Promise<void> => {
    const rootStorePaths = rootPathsByPackage.get(pkg) ?? [];
    const pin = createPinRecord({
      gitRev: options.gitRev,
      package: pkg,
      repo: options.repoName,
      rootStorePaths,
      system: options.system,
      updatedAt: nowIso
    });
    await deps.store.putText(
      pinKeyFor(options.repoName, options.system, pkg),
      serializeCanonicalJson({ ...pin }, 2),
      "application/json"
    );
  });

  const summary: PushSummary = {
    alreadyInR2,
    missingInR2,
    publishedPackages: packagesToPublish,
    system: options.system,
    totalClosurePaths: allClosurePaths.length
  };
  await deps.writeStdout(JSON.stringify(summary, null, 2));
  return summary;
}

async function main(): Promise<void> {
  const repoName = optionalEnv("REPO_NAME", Bun.env) ?? "coolheaded";
  const system = requireEnv("TARGET_SYSTEM", Bun.env);
  const activatedChecksRaw = optionalEnv("ACTIVATED_CHECKS", Bun.env) ?? "";
  const gitRev = optionalEnv("GIT_REV", Bun.env) ?? optionalEnv("GITHUB_SHA", Bun.env) ?? "unknown";
  const signingKey = requireEnv("NIX_SIGNING_PRIVATE_KEY", Bun.env);
  const r2Config = readR2ConfigFromEnv(Bun.env);
  const store = createR2ObjectStore(r2Config);

  await runPush(
    {
      commandRunner: bunCommandRunner,
      copyClosure: defaultCopyClosure,
      store,
      writeStdout
    },
    {
      activatedChecksRaw,
      gitRev,
      r2Config,
      repoName,
      signingKey,
      system
    }
  );
}

if (import.meta.main) {
  void main();
}

export { ensureNixCacheInfo, runPush, selectPackagesToPublish };
export type { CopyClosureRequest, PushDependencies, PushOptions, PushSummary };
