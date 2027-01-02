import {
  UpdateError,
  requestedOrNewerPinVersion,
  runUpdateScript,
  scriptPath
} from "coolheaded/core/updateScript.ts";
import { Effect } from "effect";
import { SUPPORTED_SYSTEMS } from "coolheaded/system/target.ts";
import { fetchJsonClient } from "coolheaded/core/fetchHttpClient.ts";
import { gitHubHeaders } from "coolheaded/source/githubVersion.ts";
import { hexSha256ToSRI } from "coolheaded/update/release.ts";
import { isRecord } from "coolheaded/core/record.ts";
import targets from "./targets.json" with { type: "json" };
import { writePinJson } from "coolheaded/pin/json.ts";

const PIN_FILE_PATH = scriptPath("pin.json", import.meta.url);
const RELEASES = "https://api.github.com/repos/clice-io/clice/releases";
const REQUEST_TIMEOUT_MS = 30_000;

void runUpdateScript(import.meta.url, (args) =>
  Effect.gen(function* updateClice(): Effect.fn.Return<void, Error> {
    const [requested] = args;
    const endpoint =
      requested !== undefined && requested.length > 0
        ? `tags/v${encodeURIComponent(requested)}`
        : "latest";
    const { value } = yield* fetchJsonClient.request({
      headers: gitHubHeaders(),
      method: "GET",
      timeoutMs: REQUEST_TIMEOUT_MS,
      url: `${RELEASES}/${endpoint}`
    });
    if (!isRecord(value) || value["draft"] !== false || value["prerelease"] !== false) {
      return yield* Effect.fail(new UpdateError("Expected a stable clice release"));
    }
    const { tag_name: tag, target_commitish: rev, assets } = value;
    if (
      typeof tag !== "string" ||
      !/^v\d+\.\d+\.\d+$/u.test(tag) ||
      typeof rev !== "string" ||
      !/^[a-f0-9]{40}$/u.test(rev) ||
      !Array.isArray(assets)
    ) {
      return yield* Effect.fail(new UpdateError("Invalid clice release metadata"));
    }
    const version = yield* requestedOrNewerPinVersion(
      args,
      () => Effect.succeed(tag.slice(1)),
      PIN_FILE_PATH
    );
    if (version === undefined) {
      return yield* Effect.void;
    }
    if (tag !== `v${version}`) {
      return yield* Effect.fail(new UpdateError(`Unexpected release ${tag} for clice ${version}`));
    }
    const platformPackageHashes: Partial<Record<keyof typeof targets, string>> = {};
    for (const system of SUPPORTED_SYSTEMS) {
      const name = `clice-${version}.${targets[system]}.tar.gz`;
      const asset: unknown = assets.find(
        (item: unknown) => isRecord(item) && item["name"] === name
      );
      const digest = isRecord(asset) ? asset["digest"] : undefined;
      if (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(digest)) {
        return yield* Effect.fail(new UpdateError(`Missing or invalid SHA-256 for ${name}`));
      }
      platformPackageHashes[system] = hexSha256ToSRI(digest.slice("sha256:".length));
    }
    return yield* writePinJson(PIN_FILE_PATH, { platformPackageHashes, rev, version });
  })
);
