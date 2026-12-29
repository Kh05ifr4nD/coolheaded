import type { ObjectStore, R2Config, R2ObjectInfo } from "./types.ts";
import { S3Client } from "bun";
import { isRecord } from "coolheaded/core/record.ts";

const LIST_PAGE_SIZE = 1000;

const MAX_ATTEMPTS = 5;
const INITIAL_DELAY_MS = 300;
const TRANSIENT_CODES = new Set([
  "ConnectionRefused",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EOF",
  "EPIPE",
  "ETIMEDOUT",
  "InternalError",
  "RequestTimeout",
  "ServiceUnavailable",
  "SlowDown",
  "Throttling",
  "TooManyRequests"
]);

function isTransient(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  const { code, message, name } = error;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) {
    return true;
  }
  // Bun may expose only a generic S3Error for HEAD or a non-XML gateway response.
  return (
    name === "S3Error" &&
    code === "UnknownError" &&
    typeof message === "string" &&
    /unexpected error|Bad Gateway|Service Unavailable|Gateway Timeout|\b(?:429|500|50[234]|52[0-4])\b/iu.test(
      message
    )
  );
}

async function withRetry<Value>(
  operation: () => Promise<Value>,
  sleep: (delay: number) => Promise<void> = Bun.sleep
): Promise<Value> {
  async function attempt(count: number): Promise<Value> {
    try {
      return await operation();
    } catch (error) {
      if (count >= MAX_ATTEMPTS || !isTransient(error)) {
        throw error;
      }
      const delay = INITIAL_DELAY_MS * 2 ** (count - 1);
      await sleep(Math.round((delay * (1 + Math.random())) / 2));
      return attempt(count + 1);
    }
  }
  return await attempt(1);
}

// A missing bucket also returns 404. Only an explicit missing key is optional.
function missingKey(error: unknown): null {
  if (isRecord(error) && error["code"] === "NoSuchKey") {
    return null;
  }
  throw error;
}

class R2ObjectStore implements ObjectStore {
  private readonly client: S3Client;

  public constructor(config: Readonly<R2Config>) {
    this.client = new S3Client({
      accessKeyId: config.accessKeyId,
      bucket: config.bucket,
      endpoint: config.endpoint,
      region: "auto",
      secretAccessKey: config.secretAccessKey
    });
  }

  public async delete(key: string): Promise<void> {
    await withRetry(() => this.client.file(key).delete()).catch(missingKey);
  }

  public async size(key: string): Promise<number | null> {
    const info = await withRetry(() => this.client.stat(key)).catch(missingKey);
    return info?.size ?? null;
  }

  public async writeFile(key: string, filePath: string): Promise<void> {
    await withRetry(() =>
      this.client.file(key).write(Bun.file(filePath), { type: "application/x-nix-nar" })
    );
  }

  public async list(prefix?: string): Promise<readonly R2ObjectInfo[]> {
    const objects: R2ObjectInfo[] = [];
    const tokens = new Set<string>();
    const { client } = this;
    async function listPage(continuationToken?: string): Promise<void> {
      const response = await withRetry(() =>
        client.list({
          ...(prefix === undefined ? {} : { prefix }),
          ...(continuationToken === undefined ? {} : { continuationToken }),
          maxKeys: LIST_PAGE_SIZE
        })
      );
      for (const item of response.contents ?? []) {
        const lastModifiedMs =
          item.lastModified !== undefined && item.lastModified.length > 0
            ? Date.parse(item.lastModified)
            : Number.NaN;
        if (!Number.isFinite(lastModifiedMs)) {
          throw new TypeError(`Invalid LastModified timestamp on R2 object ${item.key}`);
        }
        objects.push({
          eTag: item.eTag ?? "",
          key: item.key,
          lastModifiedMs,
          size: item.size ?? 0
        });
      }
      if (response.isTruncated !== true) {
        return;
      }
      const nextToken = response.nextContinuationToken;
      if (nextToken === undefined || nextToken.length === 0 || tokens.has(nextToken)) {
        throw new Error("R2 list response was truncated without nextContinuationToken");
      }
      tokens.add(nextToken);
      await listPage(nextToken);
    }
    await listPage();
    return objects;
  }

  public async readText(key: string): Promise<string | null> {
    return await withRetry(() => this.client.file(key).text()).catch(missingKey);
  }

  public async writeText(key: string, text: string, contentType = "text/plain"): Promise<void> {
    await withRetry(() => this.client.file(key).write(text, { type: contentType }));
  }
}

function requireEnv(name: string): string {
  const value = Bun.env[name]?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function createR2ConfigFromEnv(): R2Config {
  return {
    accessKeyId: requireEnv("R2_ACCESS_KEY_ID"),
    bucket: requireEnv("R2_BUCKET"),
    endpoint: requireEnv("R2_ENDPOINT"),
    secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY")
  };
}

function createR2ObjectStore(config: Readonly<R2Config>): ObjectStore {
  return new R2ObjectStore(config);
}

export { createR2ConfigFromEnv, createR2ObjectStore, requireEnv, withRetry };
