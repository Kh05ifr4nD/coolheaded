import {
  UpdateError,
  commandOutput,
  runUpdateScript,
  scriptPath
} from "coolheaded/core/updateScript.ts";
import { Effect } from "effect";
import { fetchJsonClient } from "coolheaded/core/fetchHttpClient.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { latestGitHubPathCommit } from "coolheaded/source/githubVersion.ts";
import { parseSriHash } from "coolheaded/pin/sriHash.ts";
import { writePinJson } from "coolheaded/pin/json.ts";

const PIN_FILE_PATH = scriptPath("pin.json", import.meta.url);
const OWNER = "huawei-fonts";
const REPO = "HarmonyOS-Sans";
const ARCHIVE = "HarmonyOS Sans.zip";

void runUpdateScript(import.meta.url, (_args, runner) =>
  Effect.gen(function* updateHarmonyOsSans(): Effect.fn.Return<void, Error> {
    const { date, rev } = yield* latestGitHubPathCommit(OWNER, REPO, ARCHIVE, fetchJsonClient);
    const prefetch = yield* commandOutput(runner, "nix", [
      "store",
      "prefetch-file",
      "--json",
      "--name",
      "harmonyOs-sans.zip",
      `https://media.githubusercontent.com/media/${OWNER}/${REPO}/${rev}/${encodeURIComponent(ARCHIVE)}`
    ]);
    const hash = yield* Effect.try({
      catch: (): UpdateError => new UpdateError("Invalid hash in nix prefetch output"),
      try: (): string => {
        const result: unknown = JSON.parse(prefetch);
        return parseSriHash(isRecord(result) ? result["hash"] : undefined);
      }
    });
    return yield* writePinJson(PIN_FILE_PATH, {
      packageHash: hash,
      rev,
      version: `0-unstable-${date.slice(0, "YYYY-MM-DD".length)}`
    });
  })
);
