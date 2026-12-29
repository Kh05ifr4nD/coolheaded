import { assertEquals, assertInstanceOf } from "coolheadedTestSupport/assert.ts";
import { describe, it } from "bun:test";
import { Effect } from "effect";
import { InvalidPackageHashConfigError } from "coolheaded/pin/packageHashConfig.ts";
import type { JsonResponse } from "coolheaded/core/httpClient.ts";
import { npmPackageHashConfig } from "coolheaded/npm/packageHash.ts";
import { parseSriHash } from "coolheaded/pin/sriHash.ts";
import { strictJsonClient } from "coolheadedTestSupport/httpClient.ts";

const HTTP_OK = 200;
const REQUEST_TIMEOUT_MS = 30_000;
const REQUEST = {
  headers: {},
  method: "GET",
  timeoutMs: REQUEST_TIMEOUT_MS,
  url: "https://registry.npmjs.org/example"
} as const;
const SHA512_LINUX_ARM = parseSriHash(
  "sha512-AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg=="
);

function metadata(value: unknown): JsonResponse {
  return {
    response: {
      body: new Uint8Array(),
      headers: {},
      status: HTTP_OK,
      statusText: "OK",
      url: REQUEST.url
    },
    value
  };
}

describe("npm package hash boundaries", (): void => {
  it("generates only explicitly requested platform hashes", async (): Promise<void> => {
    const strict = strictJsonClient([
      {
        effect: (): Effect.Effect<JsonResponse> =>
          Effect.succeed(
            metadata({
              versions: { "1.0.0": { dist: { integrity: SHA512_LINUX_ARM } } }
            })
          ),
        request: REQUEST
      }
    ]);
    const config = await Effect.runPromise(
      npmPackageHashConfig({
        jsonClient: strict.client,
        packageName: "example",
        systems: ["aarch64-linux", "aarch64-darwin"],
        version: "1.0.0"
      })
    );
    assertEquals(config, {
      platformPackageHashes: {
        "aarch64-darwin": SHA512_LINUX_ARM,
        "aarch64-linux": SHA512_LINUX_ARM
      },
      version: "1.0.0"
    });
    strict.assertExhausted();
  });

  it("fails malformed same-package integrity as typed config error", async (): Promise<void> => {
    const strict = strictJsonClient([
      {
        effect: (): Effect.Effect<JsonResponse> =>
          Effect.succeed(
            metadata({
              versions: { "1.0.0": { dist: { integrity: "sha512-invalid" } } }
            })
          ),
        request: REQUEST
      }
    ]);
    const error = await Effect.runPromise(
      Effect.flip(
        npmPackageHashConfig({
          jsonClient: strict.client,
          packageName: "example",
          systems: ["aarch64-darwin"],
          version: "1.0.0"
        })
      )
    );
    assertInstanceOf(error, InvalidPackageHashConfigError);
    strict.assertExhausted();
  });
});
