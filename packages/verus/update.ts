import type { HttpClient, JsonClient } from "coolheaded/core/httpClient.ts";
import {
  UpdateError,
  commandOutput,
  readTextFile,
  runUpdateScript,
  scriptPath,
  updateNewerPinVersion,
  writeTextFiles
} from "coolheaded/core/updateScript.ts";
import { fetchHttpClient, fetchJsonClient } from "coolheaded/core/fetchHttpClient.ts";
import {
  fetchText,
  hexSha256ToSRI,
  releaseHashConfig,
  releaseUrlsFromTargets
} from "coolheaded/update/release.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { Effect } from "effect";
import { SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { calendarVersionScheme } from "coolheaded/core/version.ts";
import { gitHubHeaders } from "coolheaded/source/githubVersion.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { parseSriHash } from "coolheaded/pin/sriHash.ts";
import { serializePinJson } from "coolheaded/pin/json.ts";
import { withTemporaryDirectory } from "coolheaded/core/temporaryDirectory.ts";

const OWNER = "verus-lang";
const REPO = "verus";
const PIN_FILE_PATH = scriptPath("pin.json", import.meta.url);
const CARGO_LOCK_FILE_PATH = scriptPath("Cargo.lock", import.meta.url);
const RUST_TOOLCHAIN_FILE_PATH = scriptPath("rustToolchain.json", import.meta.url);
const REQUEST_TIMEOUT_MS = 30_000;
const JSON_INDENT = 2;
const RELEASES_URL = `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=100`;
const VERUS_RELEASE_TAG_PATTERN =
  /^release\/(?<binaryVersion>0\.(?<version>\d{4}\.\d{2}\.\d{2})\.(?<rev>[0-9a-f]+))$/u;
const RUST_CHANNEL_PATTERN = /^\d+\.\d+\.\d+$/u;
const RUST_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const RUST_COMPONENTS = ["cargo", "rust-std", "rustc"] as const;
const TARGETS = {
  "aarch64-darwin": "arm64-macos",
  "aarch64-linux": "arm64-linux",
  "x86_64-linux": "x86-linux"
} as const;

type RustComponent = (typeof RUST_COMPONENTS)[number];
type SupportedSystem = (typeof SYSTEM_TARGETS)[number]["system"];
type SystemHashes = Readonly<Partial<Record<SupportedSystem, string>>>;
type ComponentHashes = Readonly<Partial<Record<RustComponent, SystemHashes>>>;

interface VerusRelease {
  readonly binaryVersion: string;
  readonly rev: string;
  readonly version: string;
}

interface RustToolchainConfig {
  readonly components: ComponentHashes;
  readonly date: string;
  readonly version: string;
}

function parseVerusReleaseEntry(entry: unknown): VerusRelease | undefined {
  if (!isRecord(entry) || entry["draft"] === true || entry["prerelease"] === true) {
    return undefined;
  }

  const tagName = entry["tag_name"];
  if (typeof tagName !== "string") {
    return undefined;
  }

  const match = VERUS_RELEASE_TAG_PATTERN.exec(tagName);
  const binaryVersion = match?.groups?.["binaryVersion"];
  const rev = match?.groups?.["rev"];
  const version = match?.groups?.["version"];
  if (
    typeof binaryVersion !== "string" ||
    typeof rev !== "string" ||
    typeof version !== "string" ||
    !calendarVersionScheme.isValid(version)
  ) {
    return undefined;
  }

  return { binaryVersion, rev, version };
}

function fetchVerusReleases(jsonClient: JsonClient): Effect.Effect<readonly VerusRelease[], Error> {
  return Effect.gen(function* loadReleases(): Effect.fn.Return<readonly VerusRelease[], Error> {
    const { value } = yield* jsonClient.request({
      headers: gitHubHeaders(),
      method: "GET",
      timeoutMs: REQUEST_TIMEOUT_MS,
      url: RELEASES_URL
    });
    if (!Array.isArray(value)) {
      return yield* Effect.fail(new UpdateError(`Invalid GitHub releases from ${RELEASES_URL}`));
    }

    const releases: VerusRelease[] = [];
    for (const entry of value) {
      const parsed = parseVerusReleaseEntry(entry);
      if (parsed !== undefined) {
        releases.push(parsed);
      }
    }

    if (releases.length === 0) {
      return yield* Effect.fail(new UpdateError(`No stable Verus releases from ${RELEASES_URL}`));
    }

    return releases;
  });
}

function latestVerusRelease(releases: readonly VerusRelease[]): VerusRelease {
  const [first, ...rest] = releases;
  if (first === undefined) {
    throw new UpdateError("No stable Verus releases available");
  }

  let latest = first;
  for (const candidate of rest) {
    if (calendarVersionScheme.compare(candidate.version, latest.version) > 0) {
      latest = candidate;
    }
  }

  return latest;
}

function parseTomlDocument(text: string, url: string): Effect.Effect<unknown, UpdateError> {
  return Effect.try({
    catch: (): UpdateError => new UpdateError(`Invalid TOML from ${url}`),
    try: (): unknown => Bun.TOML.parse(text)
  });
}

function parseRustChannel(document: unknown, url: string): Effect.Effect<string, UpdateError> {
  const toolchain = isRecord(document) ? document["toolchain"] : undefined;
  const channel = isRecord(toolchain) ? toolchain["channel"] : undefined;
  if (typeof channel !== "string" || !RUST_CHANNEL_PATTERN.test(channel)) {
    return Effect.fail(new UpdateError(`Missing Rust channel in ${url}`));
  }

  return Effect.succeed(channel);
}

function componentTargetHash(
  pkgTable: Readonly<Record<string, unknown>>,
  component: RustComponent,
  channel: string,
  date: string,
  rustTargetTriple: string,
  manifestUrl: string
): Effect.Effect<string, UpdateError> {
  const componentTable = pkgTable[component];
  const targetsTable = isRecord(componentTable) ? componentTable["target"] : undefined;
  const targetTable = isRecord(targetsTable) ? targetsTable[rustTargetTriple] : undefined;
  if (!isRecord(targetTable) || targetTable["available"] !== true) {
    return Effect.fail(
      new UpdateError(`Unavailable Rust component ${component} for ${rustTargetTriple}`)
    );
  }

  const xzHash = targetTable["xz_hash"];
  const xzUrl = targetTable["xz_url"];
  const expectedUrl = `https://static.rust-lang.org/dist/${date}/${component}-${channel}-${rustTargetTriple}.tar.xz`;
  if (typeof xzHash !== "string" || !SHA256_HEX_PATTERN.test(xzHash) || xzUrl !== expectedUrl) {
    return Effect.fail(
      new UpdateError(
        `Invalid Rust manifest entry for ${component}/${rustTargetTriple} in ${manifestUrl}`
      )
    );
  }

  return Effect.succeed(hexSha256ToSRI(xzHash));
}

function parseRustManifest(
  document: unknown,
  channel: string,
  manifestUrl: string
): Effect.Effect<RustToolchainConfig, UpdateError> {
  return Effect.gen(function* extractManifest(): Effect.fn.Return<
    RustToolchainConfig,
    UpdateError
  > {
    if (!isRecord(document)) {
      return yield* Effect.fail(new UpdateError(`Invalid Rust manifest from ${manifestUrl}`));
    }

    const { date, pkg } = document;
    if (typeof date !== "string" || !RUST_DATE_PATTERN.test(date) || !isRecord(pkg)) {
      return yield* Effect.fail(
        new UpdateError(`Missing date or pkg table in Rust manifest ${manifestUrl}`)
      );
    }

    const componentEntries: [RustComponent, SystemHashes][] = [];
    for (const component of RUST_COMPONENTS) {
      const systemEntries: [SupportedSystem, string][] = [];
      for (const target of SYSTEM_TARGETS) {
        const sriHash = yield* componentTargetHash(
          pkg,
          component,
          channel,
          date,
          target.rustTargetTriple,
          manifestUrl
        );
        systemEntries.push([target.system, sriHash]);
      }
      componentEntries.push([component, Object.fromEntries(systemEntries)]);
    }

    return {
      components: Object.fromEntries(componentEntries),
      date,
      version: channel
    };
  });
}

function fetchRustToolchainConfig(
  sourcePath: string,
  httpClient: HttpClient
): Effect.Effect<RustToolchainConfig, Error> {
  return Effect.gen(function* loadToolchain(): Effect.fn.Return<RustToolchainConfig, Error> {
    const toolchainPath = `${sourcePath}/rust-toolchain.toml`;
    const toolchainText = yield* readTextFile(toolchainPath);
    const toolchainDocument = yield* parseTomlDocument(toolchainText, toolchainPath);
    const channel = yield* parseRustChannel(toolchainDocument, toolchainPath);

    const manifestUrl = `https://static.rust-lang.org/dist/channel-rust-${channel}.toml`;
    const manifestText = yield* fetchText(manifestUrl, httpClient);
    const manifestDocument = yield* parseTomlDocument(manifestText, manifestUrl);
    return yield* parseRustManifest(manifestDocument, channel, manifestUrl);
  });
}

function serializeRustToolchain(config: Readonly<RustToolchainConfig>): string {
  return `${JSON.stringify(
    {
      components: config.components,
      date: config.date,
      version: config.version
    },
    undefined,
    JSON_INDENT
  )}\n`;
}

function fetchVerusSource(
  binaryVersion: string,
  runner: CommandRunner
): Effect.Effect<{ readonly hash: string; readonly path: string }, UpdateError> {
  return Effect.gen(function* loadSource() {
    const output = yield* commandOutput(runner, "nix", [
      "store",
      "prefetch-file",
      "--json",
      "--unpack",
      "--name",
      "source",
      `https://codeload.github.com/${OWNER}/${REPO}/tar.gz/refs/tags/release/${binaryVersion}`
    ]);
    return yield* Effect.try({
      catch: (): UpdateError => new UpdateError("Invalid Verus source prefetch output"),
      try: () => {
        const result: unknown = JSON.parse(output);
        if (!isRecord(result) || typeof result["storePath"] !== "string") {
          throw new UpdateError("Missing Verus source path");
        }
        return { hash: parseSriHash(result["hash"]), path: result["storePath"] };
      }
    });
  });
}

function verusdocLock(sourcePath: string, runner: CommandRunner): Effect.Effect<string, Error> {
  return withTemporaryDirectory((directory) =>
    Effect.zipRight(
      commandOutput(
        runner,
        "nix",
        [
          "shell",
          "--inputs-from",
          scriptPath("../..", import.meta.url),
          "nixpkgs#cargo",
          "nixpkgs#yq-go",
          "-c",
          "bash",
          scriptPath("workspace.sh", import.meta.url),
          `${sourcePath}/source`
        ],
        directory
      ),
      readTextFile(`${directory}/Cargo.lock`)
    )
  );
}

function updateVerusRelease(
  release: Readonly<VerusRelease>,
  httpClient: HttpClient,
  runner: CommandRunner
): Effect.Effect<void, Error> {
  return Effect.gen(function* writeVerusPins(): Effect.fn.Return<void, Error> {
    const urls = releaseUrlsFromTargets(
      TARGETS,
      (target: string): string =>
        `https://github.com/${OWNER}/${REPO}/releases/download/release/${release.binaryVersion}/verus-${release.binaryVersion}-${target}.zip`
    );
    const source = yield* fetchVerusSource(release.binaryVersion, runner);
    const [toolchain, hashConfig, lock] = yield* Effect.all(
      [
        fetchRustToolchainConfig(source.path, httpClient),
        releaseHashConfig(release.version, urls, "sha256Digest", httpClient),
        verusdocLock(source.path, runner)
      ],
      { concurrency: "unbounded" }
    );

    yield* writeTextFiles({
      [CARGO_LOCK_FILE_PATH]: lock,
      [PIN_FILE_PATH]: serializePinJson({
        binaryVersion: release.binaryVersion,
        packageHash: source.hash,
        platformPackageHashes: hashConfig.platformPackageHashes,
        rev: release.rev,
        version: release.version
      }),
      [RUST_TOOLCHAIN_FILE_PATH]: serializeRustToolchain(toolchain)
    });
  });
}

function updateVerusProgram(
  args: readonly string[],
  jsonClient: JsonClient,
  httpClient: HttpClient,
  runner: CommandRunner
): Effect.Effect<void, Error> {
  let cachedReleases: readonly VerusRelease[] | null = null;
  function loadReleases(): Effect.Effect<readonly VerusRelease[], Error> {
    if (cachedReleases !== null) {
      return Effect.succeed(cachedReleases);
    }
    return Effect.map(fetchVerusReleases(jsonClient), (releases): readonly VerusRelease[] => {
      cachedReleases = releases;
      return releases;
    });
  }

  return updateNewerPinVersion(
    args,
    (): Effect.Effect<string, Error> =>
      Effect.map(
        loadReleases(),
        (releases: readonly VerusRelease[]): string => latestVerusRelease(releases).version
      ),
    PIN_FILE_PATH,
    (version: string): Effect.Effect<void, Error> =>
      Effect.flatMap(
        loadReleases(),
        (releases: readonly VerusRelease[]): Effect.Effect<void, Error> => {
          const release = releases.find(
            (candidate: Readonly<VerusRelease>): boolean => candidate.version === version
          );
          return release === undefined
            ? Effect.fail(new UpdateError(`No stable Verus release found for version ${version}`))
            : updateVerusRelease(release, httpClient, runner);
        }
      ),
    calendarVersionScheme
  );
}

void runUpdateScript(import.meta.url, (args, runner) =>
  updateVerusProgram(args, fetchJsonClient, fetchHttpClient, runner)
);
