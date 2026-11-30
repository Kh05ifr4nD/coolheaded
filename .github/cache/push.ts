import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createR2Client,
  createR2ConfigFromEnv,
  extractStoreHash,
  type PinRecord,
  requireEnv,
  runConcurrent
} from "./r2.ts";

const DEFAULT_UPSTREAM_CACHE = "https://cache.nixos.org";
const NIX_CACHE_INFO_CONTENT = "StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n";
const COPY_CHUNK_SIZE = 200;
const CHECK_CONCURRENCY = 16;

async function execCapture(cmd: string[], extraEnv?: Record<string, string>): Promise<string> {
  const proc = Bun.spawn(cmd, {
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stderr: "pipe",
    stdout: "pipe"
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ]);
  if (exitCode !== 0) {
    throw new Error(`Command failed (${exitCode}): ${cmd.join(" ")}\n${stderr.trim()}`);
  }
  return stdout;
}

async function execInherit(cmd: string[], extraEnv?: Record<string, string>): Promise<void> {
  const proc = Bun.spawn(cmd, {
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stderr: "inherit",
    stdout: "inherit"
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`Command failed (${exitCode}): ${cmd.join(" ")}`);
  }
}

async function existsInUpstream(upstreamUrl: string, hash: string): Promise<boolean> {
  const base = upstreamUrl.replace(/\/+$/, "");
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(`${base}/${hash}.narinfo`, {
        method: "HEAD",
        signal: AbortSignal.timeout(10_000)
      });
      if (response.status === 200) {
        return true;
      }
      if (response.status === 404) {
        return false;
      }
    } catch {
      // Retry once, then fall back to uploading (safe default)
    }
  }
  return false;
}

async function ensureNixCacheInfo(s3: ReturnType<typeof createR2Client>): Promise<void> {
  const file = s3.file("nix-cache-info");
  const exists = await s3.exists("nix-cache-info");
  if (exists) {
    const current = await file.text();
    if (current.includes("WantMassQuery: 1") && current.includes("Priority:")) {
      return;
    }
  }
  await file.write(NIX_CACHE_INFO_CONTENT, { type: "text/plain" });
  console.log("Initialized nix-cache-info in R2");
}

async function main(): Promise<void> {
  const repoName = process.env.REPO_NAME?.trim() || "coolheaded";
  const system = requireEnv("TARGET_SYSTEM");
  const activatedChecksRaw = process.env.ACTIVATED_CHECKS?.trim() || "";
  const gitRev = process.env.GIT_REV?.trim() || process.env.GITHUB_SHA?.trim() || "unknown";
  const upstreamUrl = process.env.UPSTREAM_SUBSTITUTER?.trim() || DEFAULT_UPSTREAM_CACHE;
  const signingKey = requireEnv("NIX_SIGNING_PRIVATE_KEY");
  const r2Config = createR2ConfigFromEnv();
  const s3 = createR2Client(r2Config);

  const packageNamesJson = await execCapture([
    "nix",
    "eval",
    "--json",
    `.#packages.${system}`,
    "--apply",
    "builtins.attrNames"
  ]);
  const allPackages = JSON.parse(packageNamesJson) as string[];
  const allPackageSet = new Set(allPackages);

  const requestedChecks = activatedChecksRaw.split(/\s+/).filter(Boolean);
  const packagesToPublish =
    requestedChecks.length === 1 && requestedChecks[0] === "__ALL__"
      ? [...allPackages].sort()
      : [...new Set(requestedChecks.filter((name) => allPackageSet.has(name)))].sort();

  if (packagesToPublish.length === 0) {
    console.log(
      `No real packages.${system}.* outputs in activated checks (${requestedChecks.join(", ") || "none"}); skipping R2 publish.`
    );
    return;
  }

  console.log(
    `Publishing ${packagesToPublish.length} packages for ${system}: ${packagesToPublish.join(", ")}`
  );

  const rootPathsByPackage = new Map<string, string[]>();
  const rootPathSet = new Set<string>();
  const allClosurePaths = new Set<string>();

  for (const pkg of packagesToPublish) {
    const outPathsStdout = await execCapture([
      "nix",
      "build",
      "--no-link",
      "--print-out-paths",
      `.#packages.${system}.${pkg}`
    ]);
    const outPaths = outPathsStdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (outPaths.length === 0) {
      throw new Error(`Package .#packages.${system}.${pkg} produced no store paths`);
    }
    rootPathsByPackage.set(pkg, outPaths);
    for (const p of outPaths) {
      rootPathSet.add(p);
    }

    const closureStdout = await execCapture(["nix", "path-info", "-r", ...outPaths]);
    for (const line of closureStdout.split(/\r?\n/)) {
      const storePath = line.trim();
      if (storePath) {
        allClosurePaths.add(storePath);
      }
    }
  }

  const closureList = [...allClosurePaths].sort();
  console.log(
    `Resolved ${closureList.length} unique closure store paths across ${packagesToPublish.length} packages.`
  );

  let skippedR2 = 0;
  let skippedUpstream = 0;
  const uploadFlags = await runConcurrent(closureList, CHECK_CONCURRENCY, async (storePath) => {
    const hash = extractStoreHash(storePath);
    if (await s3.exists(`${hash}.narinfo`)) {
      skippedR2 += 1;
      return false;
    }
    // Always ensure package root outputs exist in R2 so .latest pins remain self-contained
    if (!rootPathSet.has(storePath) && (await existsInUpstream(upstreamUrl, hash))) {
      skippedUpstream += 1;
      return false;
    }
    return true;
  });

  const pathsToUpload = closureList.filter((_, idx) => uploadFlags[idx]);
  console.log(
    `Dedup result: upload=${pathsToUpload.length}, alreadyInR2=${skippedR2}, upstreamCache=${skippedUpstream}`
  );

  await ensureNixCacheInfo(s3);

  if (pathsToUpload.length > 0) {
    const tempDir = await mkdtemp(join(tmpdir(), "nix-cache-key-"));
    const keyFile = join(tempDir, "signing.sec");
    try {
      await writeFile(keyFile, `${signingKey.trim()}\n`, { mode: 0o600 });
      await chmod(keyFile, 0o600);

      const dest = `s3://${r2Config.bucket}?endpoint=${r2Config.endpoint}&region=auto&compression=zstd&secret-key=${keyFile}`;
      const copyEnv: Record<string, string> = {
        AWS_ACCESS_KEY_ID: r2Config.accessKeyId,
        AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
        AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
        AWS_SECRET_ACCESS_KEY: r2Config.secretAccessKey
      };

      for (let i = 0; i < pathsToUpload.length; i += COPY_CHUNK_SIZE) {
        const chunk = pathsToUpload.slice(i, i + COPY_CHUNK_SIZE);
        console.log(
          `Uploading chunk ${Math.floor(i / COPY_CHUNK_SIZE) + 1}/${Math.ceil(pathsToUpload.length / COPY_CHUNK_SIZE)} (${chunk.length} paths)...`
        );
        await execInherit(["nix", "copy", "--no-recursive", "--to", dest, ...chunk], copyEnv);
      }
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  }

  // Verify every root hash exists in R2 before publishing pins
  const rootPathsList = [...rootPathSet];
  const rootVerification = await runConcurrent(
    rootPathsList,
    CHECK_CONCURRENCY,
    async (storePath) => {
      const hash = extractStoreHash(storePath);
      const exists = await s3.exists(`${hash}.narinfo`);
      return { exists, hash, storePath };
    }
  );
  const missingRoots = rootVerification.filter((item) => !item.exists);
  if (missingRoots.length > 0) {
    throw new Error(
      `Post-upload verification failed: missing root .narinfo in R2: ${missingRoots.map((m) => m.storePath).join(", ")}`
    );
  }

  const nowIso = new Date().toISOString();
  await runConcurrent(packagesToPublish, CHECK_CONCURRENCY, async (pkg) => {
    const rootStorePaths = rootPathsByPackage.get(pkg) ?? [];
    const pin: PinRecord = {
      gitRev,
      package: pkg,
      repo: repoName,
      rootHashes: rootStorePaths.map((storePath) => extractStoreHash(storePath)),
      rootStorePaths,
      schemaVersion: 1,
      system,
      updatedAt: nowIso
    };
    const pinKey = `_gc/pins/${repoName}.${system}.${pkg}.latest.json`;
    await s3.file(pinKey).write(`${JSON.stringify(pin, null, 2)}\n`, { type: "application/json" });
  });

  console.log(
    JSON.stringify(
      {
        publishedPackages: packagesToPublish,
        skippedR2,
        skippedUpstream,
        system,
        totalClosurePaths: closureList.length,
        uploadedPaths: pathsToUpload.length
      },
      null,
      2
    )
  );
}

await main();
