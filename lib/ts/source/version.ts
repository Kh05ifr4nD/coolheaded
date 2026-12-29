import type { JsonClient, JsonClientError } from "coolheaded/core/httpClient.ts";
import { Effect } from "effect";
import { isRecord } from "coolheaded/core/record.ts";
import { isSemver } from "coolheaded/core/version.ts";
import { jsonValue } from "coolheaded/core/json.ts";
import { npmRegistryPackageUrl } from "coolheaded/npm/registry.ts";

type VersionSourceErrorKind = "invalidMetadata" | "missingVersion" | "pagination";

class VersionSourceError extends Error {
  public readonly kind: VersionSourceErrorKind;
  public readonly url: string;

  public constructor(kind: VersionSourceErrorKind, url: string, message: string) {
    super(message);
    this.kind = kind;
    this.name = "VersionSourceError";
    this.url = url;
  }
}

function registryVersion(
  registry: "npm" | "PyPI",
  url: string,
  client: JsonClient
): Effect.Effect<string, JsonClientError | VersionSourceError> {
  const [group, field] =
    registry === "npm" ? (["dist-tags", "latest"] as const) : (["info", "version"] as const);
  return Effect.flatMap(
    jsonValue(url, client),
    (metadata: unknown): Effect.Effect<string, VersionSourceError> => {
      if (!isRecord(metadata)) {
        return Effect.fail(
          new VersionSourceError("invalidMetadata", url, `Invalid ${registry} metadata for ${url}`)
        );
      }
      const section = metadata[group];
      const version = isRecord(section) ? section[field] : undefined;
      if (typeof version !== "string" || version.length === 0) {
        return Effect.fail(
          new VersionSourceError(
            "missingVersion",
            url,
            `Missing ${registry} latest version for ${url}`
          )
        );
      }
      return isSemver(version)
        ? Effect.succeed(version)
        : Effect.fail(
            new VersionSourceError(
              "invalidMetadata",
              url,
              `Invalid ${registry} latest version for ${url}: ${version}`
            )
          );
    }
  );
}

function latestNpmVersion(
  packageName: string,
  client: JsonClient
): ReturnType<typeof registryVersion> {
  return registryVersion("npm", npmRegistryPackageUrl(packageName), client);
}

function latestPyPiVersion(
  projectName: string,
  client: JsonClient
): ReturnType<typeof registryVersion> {
  return registryVersion(
    "PyPI",
    `https://pypi.org/pypi/${encodeURIComponent(projectName)}/json`,
    client
  );
}

export { latestNpmVersion, latestPyPiVersion, VersionSourceError };
export type { VersionSourceErrorKind };
