import { SUPPORTED_SYSTEMS } from "coolheaded/system/target.ts";
import { fetchJsonClient } from "coolheaded/core/fetchHttpClient.ts";
import { runUpdateScript } from "coolheaded/core/updateScript.ts";
import { updateNpmTarballPackage } from "coolheaded/npm/tarball.ts";

void runUpdateScript(import.meta.url, (args, runner) =>
  updateNpmTarballPackage({
    args,
    importMetaUrl: import.meta.url,
    jsonClient: fetchJsonClient,
    packageName: "@hackmd/hackmd-cli",
    removeDependencies: ["cli-ux", "oclif"],
    runner,
    systems: SUPPORTED_SYSTEMS,
    tarballBaseName: "hackmd-cli"
  })
);
