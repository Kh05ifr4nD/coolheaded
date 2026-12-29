import type { JsonClient, JsonClientError } from "coolheaded/core/httpClient.ts";
import { Effect } from "effect";

const REQUEST_TIMEOUT_MS = 30_000;

function jsonValue(url: string, client: JsonClient): Effect.Effect<unknown, JsonClientError> {
  return Effect.map(
    client.request({ headers: {}, method: "GET", timeoutMs: REQUEST_TIMEOUT_MS, url }),
    ({ value }: Readonly<{ value: unknown }>): unknown => value
  );
}

export { jsonValue };
