import type { HttpRequest, HttpResponse } from "coolheaded/core/httpClient.ts";
import { assertEquals, assertInstanceOf } from "coolheadedTestSupport/assert.ts";
import {
  releaseHashConfig,
  releaseHashUpdateProgram,
  releaseUrlsFromTargets
} from "coolheaded/update/release.ts";
import { Effect } from "effect";
import { InvalidPackageHashConfigError } from "coolheaded/pin/packageHashConfig.ts";
import { readFile } from "node:fs/promises";
import { strictHttpClient } from "coolheadedTestSupport/httpClient.ts";
import { test } from "bun:test";
import { withTemporaryFile } from "coolheadedTestSupport/temporaryFile.ts";

const VERSION = "1.0.0";
const HTTP_OK = 200;
const REQUEST_TIMEOUT_MS = 30_000;
const EMPTY_SRI = "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
const INITIAL_PIN = '{"version":"0.0.0"}\n';
const DECLARATIONS = [
  { "aarch64-darwin": "darwin.tar.gz" },
  { "aarch64-linux": "linux-arm.tar.gz", "x86_64-linux": "linux-x64.tar.gz" }
] as const;

function plan(
  url: string,
  body: readonly number[]
): Parameters<typeof strictHttpClient>[0][number] {
  const request: HttpRequest = { headers: {}, method: "GET", timeoutMs: REQUEST_TIMEOUT_MS, url };
  const response: HttpResponse = {
    body: Uint8Array.from(body),
    headers: {},
    status: HTTP_OK,
    statusText: "OK",
    url
  };
  return { effect: () => Effect.succeed(response), request };
}

for (const declaration of DECLARATIONS) {
  const systems = Object.keys(declaration);
  const platformPackageHashes = Object.fromEntries(systems.map((system) => [system, EMPTY_SRI]));
  const expectedPin = { platformPackageHashes, version: VERSION };

  test(`release update requests only declared platforms: ${systems.join(", ")}`, async () => {
    const urls = releaseUrlsFromTargets(declaration, (asset) => `https://example.test/${asset}`);
    assertEquals(Object.keys(urls), systems);
    const http = strictHttpClient(Object.values(urls).map((url) => plan(url, [])));
    await withTemporaryFile(INITIAL_PIN, async (pinFilePath) => {
      await Effect.runPromise(
        releaseHashUpdateProgram({
          args: [VERSION],
          httpClient: http.client,
          latestVersion: () => Effect.succeed(VERSION),
          pinFilePath,
          source: "sha256Digest",
          urlsForVersion: () => urls
        })
      );
      const pin: unknown = JSON.parse(await readFile(pinFilePath, "utf8"));
      assertEquals(pin, expectedPin);
      http.assertExhausted();
    });
  });
}

test("release hash configuration rejects an empty platform declaration", async () => {
  const http = strictHttpClient([]);
  const error = await Effect.runPromise(
    Effect.flip(releaseHashConfig(VERSION, {}, "sha256Digest", http.client))
  );
  assertInstanceOf(error, InvalidPackageHashConfigError);
  http.assertExhausted();
});
