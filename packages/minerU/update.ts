import { runUpdateScript, scriptPath } from "coolheaded/core/updateScript.ts";
import { fetchJsonClient } from "coolheaded/core/fetchHttpClient.ts";
import { latestPyPiVersion } from "coolheaded/source/version.ts";
import { updateFlakeUvLock } from "coolheaded/update/uvLock.ts";

const PACKAGE_NAME = "minerU";
const PYPI_PACKAGE_NAME = "mineru";
const PIN_FILE_PATH = scriptPath("pin.json", import.meta.url);
const REPOSITORY_ROOT_PATH = scriptPath("../../", import.meta.url);
const UV_LOCK_FILE_PATH = scriptPath("uv.lock", import.meta.url);

void runUpdateScript(import.meta.url, (args, runner) =>
  updateFlakeUvLock({
    args,
    latestVersion: () => latestPyPiVersion(PYPI_PACKAGE_NAME, fetchJsonClient),
    packageName: PACKAGE_NAME,
    pinFilePath: PIN_FILE_PATH,
    repositoryRootPath: REPOSITORY_ROOT_PATH,
    runner,
    uvLockFilePath: UV_LOCK_FILE_PATH
  })
);
