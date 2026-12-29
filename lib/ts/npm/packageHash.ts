import type { JsonClient, JsonClientError } from "coolheaded/core/httpClient.ts";
import { Effect } from "effect";
import type { SupportedSystem } from "coolheaded/system/target.ts";
import { UpdateError } from "coolheaded/core/updateScript.ts";
import { isRecord } from "coolheaded/core/record.ts";
import { jsonValue } from "coolheaded/core/json.ts";
import { npmRegistryPackageUrl } from "coolheaded/npm/registry.ts";
import { packageHashConfig } from "coolheaded/pin/packageHashConfig.ts";

interface NpmPackageHashRequest {
  readonly jsonClient: JsonClient;
  readonly packageName: string;
  readonly systems: readonly SupportedSystem[];
  readonly version: string;
}

function npmPackageHash(
  packageName: string,
  version: string,
  jsonClient: JsonClient
): Effect.Effect<string, JsonClientError | UpdateError> {
  const url = npmRegistryPackageUrl(packageName);
  return Effect.flatMap(
    jsonValue(url, jsonClient),
    (metadata: unknown): Effect.Effect<string, UpdateError> => {
      const versions = isRecord(metadata) ? metadata["versions"] : undefined;
      const entry = isRecord(versions) ? versions[version] : undefined;
      const dist = isRecord(entry) ? entry["dist"] : undefined;
      const integrity = isRecord(dist) ? dist["integrity"] : undefined;
      return typeof integrity === "string" && integrity.length > 0
        ? Effect.succeed(integrity)
        : Effect.fail(new UpdateError(`Missing integrity for ${packageName}@${version} in ${url}`));
    }
  );
}

function npmPackageHashConfig(
  request: NpmPackageHashRequest
): Effect.Effect<
  Effect.Effect.Success<ReturnType<typeof packageHashConfig>>,
  Effect.Effect.Error<ReturnType<typeof packageHashConfig>> | JsonClientError | UpdateError
> {
  return Effect.flatMap(
    npmPackageHash(request.packageName, request.version, request.jsonClient),
    (hash: string): ReturnType<typeof packageHashConfig> =>
      packageHashConfig({
        platformPackageHashes: Object.fromEntries(request.systems.map((system) => [system, hash])),
        version: request.version
      })
  );
}

export { npmPackageHash, npmPackageHashConfig };
