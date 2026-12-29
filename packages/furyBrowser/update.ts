import { fetchHttpClient, fetchJsonClient } from "coolheaded/core/fetchHttpClient.ts";
import { runUpdateScript, scriptPath } from "coolheaded/core/updateScript.ts";
import { latestGitHubVersion } from "coolheaded/source/githubVersion.ts";
import { releaseHashUpdateProgram } from "coolheaded/update/release.ts";

const OWNER = "furyteamtop";
const REPO = "fury-antidetect-browser";
const PIN_FILE_PATH = scriptPath("pin.json", import.meta.url);

void runUpdateScript(import.meta.url, (args) =>
  releaseHashUpdateProgram({
    args,
    httpClient: fetchHttpClient,
    latestVersion: () =>
      latestGitHubVersion({ owner: OWNER, repo: REPO, source: "releases" }, fetchJsonClient),
    pinFilePath: PIN_FILE_PATH,
    source: "sha256Digest",
    urlsForVersion: (version) => ({
      "aarch64-darwin": `https://github.com/${OWNER}/${REPO}/releases/download/v${version}/fury-${version}-macos-arm64.app.tar.gz`
    })
  })
);
