import { fetchHttpClient, fetchJsonClient } from "coolheaded/core/fetchHttpClient.ts";
import { releaseHashUpdateProgram, releaseUrlsFromTargets } from "coolheaded/update/release.ts";
import { runUpdateScript, scriptPath } from "coolheaded/core/updateScript.ts";
import { latestGitHubVersion } from "coolheaded/source/githubVersion.ts";

const OWNER = "verus-lang";
const REPO = "verusfmt";
const PIN_FILE_PATH = scriptPath("pin.json", import.meta.url);
const TARGETS = {
  "aarch64-darwin": "aarch64-apple-darwin",
  "x86_64-linux": "x86_64-unknown-linux-gnu"
} as const;

runUpdateScript(import.meta.url, (args) =>
  releaseHashUpdateProgram({
    args,
    httpClient: fetchHttpClient,
    latestVersion: () =>
      latestGitHubVersion({ owner: OWNER, repo: REPO, source: "releases" }, fetchJsonClient),
    pinFilePath: PIN_FILE_PATH,
    source: "sha256Sum",
    urlsForVersion: (version) =>
      releaseUrlsFromTargets(
        TARGETS,
        (target) =>
          `https://github.com/${OWNER}/${REPO}/releases/download/v${version}/verusfmt-${target}.tar.xz.sha256`
      )
  })
);
