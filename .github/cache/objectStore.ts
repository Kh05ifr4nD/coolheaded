import type {
  EnvMap,
  ObjectStore,
  R2Config,
  R2ObjectInfo,
  RetryOptions,
  SettledOutcome
} from "./types.ts";
import { S3Client } from "bun";

const DEFAULT_IO_CONCURRENCY = 8;
const DEFAULT_RETRY_ATTEMPTS = 5;
const DEFAULT_RETRY_BASE_DELAY_MS = 300;
const DEFAULT_RETRY_MAX_DELAY_MS = 5000;
const HTTP_STATUS_BAD_REQUEST = 400;
const HTTP_STATUS_FORBIDDEN = 403;
const HTTP_STATUS_NOT_FOUND = 404;
const HTTP_STATUS_TOO_MANY_REQUESTS = 429;
const HTTP_STATUS_INTERNAL_SERVER_ERROR = 500;
const HTTP_STATUS_BAD_GATEWAY = 502;
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503;
const HTTP_STATUS_GATEWAY_TIMEOUT = 504;
const HTTP_STATUS_CLOUDFLARE_MIN = 520;
const HTTP_STATUS_CLOUDFLARE_MAX = 524;
const JITTER_BASE_FACTOR = 0.5;
const LIST_MAX_KEYS = 1000;
const MAX_CAUSE_DEPTH = 4;

const NOT_FOUND_CODES = new Set(["ENOENT", "NoSuchKey", "NotFound"]);
const PERMANENT_CODES = new Set([
  "AccessDenied",
  "BadRequest",
  "InvalidAccessKeyId",
  "InvalidArgument",
  "MalformedXML",
  "SignatureDoesNotMatch"
]);
const RETRYABLE_CODES = new Set([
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
  "ThrottlingException"
]);
const RETRYABLE_HTTP_STATUSES = new Set([
  HTTP_STATUS_TOO_MANY_REQUESTS,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
  HTTP_STATUS_BAD_GATEWAY,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  HTTP_STATUS_GATEWAY_TIMEOUT
]);
const PERMANENT_HTTP_STATUSES = new Set([
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_FORBIDDEN,
  HTTP_STATUS_NOT_FOUND
]);

const NOT_FOUND_MESSAGE_RE =
  /\b(?:NoSuchKey|NotFound|ENOENT)\b|(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[:=\s]+|<title>\s*|<h1>\s*)404\b|\b404\s+Not\s+Found\b/iu;
const PERMANENT_MESSAGE_RE =
  /Fail-closed abort|\b(?:AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|BadRequest)\b|(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[:=\s]+|<title>\s*|<h1>\s*)(?:400|403)\b|\b(?:400\s+Bad\s+Request|403\s+Forbidden)\b/iu;
const RETRYABLE_MESSAGE_RE =
  /(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[:=\s]+|<title>\s*|<h1>\s*)(?:429|500|502|503|504|520|521|522|523|524)\b|\b(?:429\s+Too\s+Many\s+Requests|500\s+Internal\s+Server\s+Error|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|52[0-4]\s+[A-Za-z]+)\b|Bad Gateway|Service Unavailable|Gateway Timeout|SlowDown|InternalError|RequestTimeout|Throttling|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ConnectionRefused|ECONNREFUSED|\bEOF\b/iu;
const UNEXPECTED_S3_ERROR_RE = /unexpected error/iu;

interface ErrorInspection {
  readonly cause: unknown;
  readonly code: string | undefined;
  readonly message: string;
  readonly name: string;
  readonly status: number | undefined;
}

function isObjectRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringProperty(
  record: Readonly<Record<string, unknown>>,
  key: string
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function readNumberProperty(
  record: Readonly<Record<string, unknown>>,
  key: string
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function inspectError(error: unknown): ErrorInspection {
  if (error instanceof Error) {
    const record: Readonly<Record<string, unknown>> = isObjectRecord(error) ? error : {};
    const status =
      readNumberProperty(record, "status") ??
      readNumberProperty(record, "statusCode") ??
      readNumberProperty(record, "httpStatusCode");
    return {
      cause: error.cause,
      code: readStringProperty(record, "code"),
      message: error.message,
      name: error.name,
      status
    };
  }
  if (isObjectRecord(error)) {
    const status =
      readNumberProperty(error, "status") ??
      readNumberProperty(error, "statusCode") ??
      readNumberProperty(error, "httpStatusCode");
    return {
      cause: error["cause"],
      code: readStringProperty(error, "code"),
      message: readStringProperty(error, "message") ?? "",
      name: readStringProperty(error, "name") ?? "",
      status
    };
  }
  return {
    cause: undefined,
    code: undefined,
    message: typeof error === "string" ? error : "",
    name: "",
    status: undefined
  };
}

function isNotFoundErrorAtDepth(error: unknown, depth: number): boolean {
  if (error === undefined || error === null || depth > MAX_CAUSE_DEPTH) {
    return false;
  }
  const info = inspectError(error);
  if (info.status === HTTP_STATUS_NOT_FOUND) {
    return true;
  }
  if (info.code !== undefined && NOT_FOUND_CODES.has(info.code)) {
    return true;
  }
  if (NOT_FOUND_MESSAGE_RE.test(info.name) || NOT_FOUND_MESSAGE_RE.test(info.message)) {
    return true;
  }
  return isNotFoundErrorAtDepth(info.cause, depth + 1);
}

function isNotFoundError(error: unknown): boolean {
  return isNotFoundErrorAtDepth(error, 0);
}

function isRetryableStatus(status: number): boolean {
  return (
    RETRYABLE_HTTP_STATUSES.has(status) ||
    (status >= HTTP_STATUS_CLOUDFLARE_MIN && status <= HTTP_STATUS_CLOUDFLARE_MAX)
  );
}

function isPermanentErrorAtDepth(error: unknown, depth: number): boolean {
  if (error === undefined || error === null || depth > MAX_CAUSE_DEPTH) {
    return false;
  }
  if (error instanceof SyntaxError) {
    return true;
  }
  const info = inspectError(error);
  if (info.status !== undefined && PERMANENT_HTTP_STATUSES.has(info.status)) {
    return true;
  }
  if (
    info.code !== undefined &&
    (NOT_FOUND_CODES.has(info.code) || PERMANENT_CODES.has(info.code))
  ) {
    return true;
  }
  if (
    NOT_FOUND_MESSAGE_RE.test(info.name) ||
    NOT_FOUND_MESSAGE_RE.test(info.message) ||
    PERMANENT_MESSAGE_RE.test(info.name) ||
    PERMANENT_MESSAGE_RE.test(info.message)
  ) {
    return true;
  }
  return isPermanentErrorAtDepth(info.cause, depth + 1);
}

function isRetryableSignalAtDepth(error: unknown, depth: number): boolean {
  if (error === undefined || error === null || depth > MAX_CAUSE_DEPTH) {
    return false;
  }
  const info = inspectError(error);
  if (info.status !== undefined && isRetryableStatus(info.status)) {
    return true;
  }
  if (info.code !== undefined && RETRYABLE_CODES.has(info.code)) {
    return true;
  }
  if (
    info.name === "S3Error" &&
    info.code === "UnknownError" &&
    UNEXPECTED_S3_ERROR_RE.test(info.message)
  ) {
    return true;
  }
  if (RETRYABLE_MESSAGE_RE.test(info.name) || RETRYABLE_MESSAGE_RE.test(info.message)) {
    return true;
  }
  return isRetryableSignalAtDepth(info.cause, depth + 1);
}

function isRetryableR2Error(error: unknown): boolean {
  if (isPermanentErrorAtDepth(error, 0)) {
    return false;
  }
  return isRetryableSignalAtDepth(error, 0);
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function defaultRandom(): number {
  return Math.random();
}

async function defaultSleep(delayMs: number): Promise<void> {
  await Bun.sleep(delayMs);
}

async function runAsyncLoop(step: () => Promise<boolean>): Promise<void> {
  function onStep(hasMore: boolean): Promise<void> | undefined {
    if (hasMore) {
      return step().then(onStep);
    }
    return undefined;
  }
  await step().then(onStep);
}

async function withRetry<Value>(
  operation: () => Promise<Value>,
  options: RetryOptions = {}
): Promise<Value> {
  const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? DEFAULT_RETRY_ATTEMPTS));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS);
  const random = options.random ?? defaultRandom;
  const sleep = options.sleep ?? defaultSleep;

  async function executeAttempt(attempt: number): Promise<Value> {
    try {
      return await operation();
    } catch (error: unknown) {
      if (attempt >= maxAttempts || !isRetryableR2Error(error)) {
        throw error;
      }
      const exponentialCap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = JITTER_BASE_FACTOR + JITTER_BASE_FACTOR * clampUnitInterval(random());
      const delayMs = Math.round(exponentialCap * jitter);
      await sleep(delayMs);
      return executeAttempt(attempt + 1);
    }
  }

  const result = await executeAttempt(1);
  return result;
}

async function deleteIdempotent(
  operation: () => Promise<void>,
  retryOptions?: RetryOptions
): Promise<void> {
  try {
    await withRetry(operation, retryOptions);
  } catch (error: unknown) {
    if (isNotFoundError(error)) {
      return;
    }
    throw error;
  }
}

async function runPool<Item, Result>(
  items: readonly Item[],
  concurrency: number,
  worker: (item: Item, index: number) => Promise<Result>
): Promise<readonly Result[]> {
  if (items.length === 0) {
    return [];
  }
  const workerCount = Math.max(1, Math.min(Math.trunc(concurrency), items.length));
  const results = Array.from<Result>({ length: items.length });
  let nextIndex = 0;

  async function runOneStep(): Promise<boolean> {
    const current = nextIndex;
    nextIndex += 1;
    if (current >= items.length) {
      return false;
    }
    const item = items[current];
    if (item === undefined) {
      return false;
    }
    results[current] = await worker(item, current);
    return nextIndex < items.length;
  }

  await Promise.all(
    Array.from({ length: workerCount }, async (): Promise<void> => {
      await runAsyncLoop(runOneStep);
    })
  );
  return results;
}

async function runBounded<Item, Result>(
  items: readonly Item[],
  concurrency: number,
  worker: (item: Item, index: number) => Promise<Result>
): Promise<readonly Result[]> {
  const results = await runPool(items, concurrency, worker);
  return results;
}

async function runBoundedSettled<Item, Result>(
  items: readonly Item[],
  concurrency: number,
  worker: (item: Item, index: number) => Promise<Result>
): Promise<readonly SettledOutcome<Result>[]> {
  const outcomes = await runPool(
    items,
    concurrency,
    async (item: Item, index: number): Promise<SettledOutcome<Result>> => {
      try {
        const value = await worker(item, index);
        return { ok: true, value };
      } catch (error: unknown) {
        return { error, ok: false };
      }
    }
  );
  return outcomes;
}

function requireEnv(name: string, env: EnvMap = Bun.env): string {
  const value = env[name]?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function readR2ConfigFromEnv(env: EnvMap = Bun.env): R2Config {
  return {
    accessKeyId: requireEnv("R2_ACCESS_KEY_ID", env),
    bucket: requireEnv("R2_BUCKET", env),
    endpoint: requireEnv("R2_ENDPOINT", env),
    secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY", env)
  };
}

function createR2ObjectStore(config: R2Config, retryOptions?: RetryOptions): ObjectStore {
  const client = new S3Client({
    accessKeyId: config.accessKeyId,
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: "auto",
    secretAccessKey: config.secretAccessKey
  });

  async function listAll(prefix?: string): Promise<readonly R2ObjectInfo[]> {
    const accumulated: R2ObjectInfo[] = [];
    let continuationToken: string | null = null;

    await runAsyncLoop(async (): Promise<boolean> => {
      const token = continuationToken;
      const response = await withRetry(
        (): Promise<Awaited<ReturnType<S3Client["list"]>>> =>
          client.list({
            ...(prefix === undefined ? {} : { prefix }),
            ...(token === null ? {} : { continuationToken: token }),
            maxKeys: LIST_MAX_KEYS
          }),
        retryOptions
      );

      for (const item of response.contents ?? []) {
        const parsedMs =
          item.lastModified === undefined ? Number.NaN : Date.parse(item.lastModified);
        if (!Number.isFinite(parsedMs)) {
          throw new TypeError(
            `Invalid LastModified timestamp on R2 object ${item.key}: ${String(item.lastModified)}`
          );
        }
        accumulated.push({
          eTag: item.eTag ?? "",
          key: item.key,
          lastModifiedMs: parsedMs,
          size: item.size ?? 0
        });
      }

      if (response.isTruncated !== true) {
        return false;
      }
      if (
        response.nextContinuationToken === undefined ||
        response.nextContinuationToken.length === 0
      ) {
        throw new Error("R2 list response was truncated without nextContinuationToken");
      }
      continuationToken = response.nextContinuationToken;
      return true;
    });

    return accumulated;
  }

  return {
    delete: async (key: string): Promise<void> => {
      await deleteIdempotent(async (): Promise<void> => {
        await client.file(key).delete();
      }, retryOptions);
    },
    exists: (key: string): Promise<boolean> =>
      withRetry((): Promise<boolean> => client.exists(key), retryOptions),
    getText: async (key: string): Promise<string | null> => {
      try {
        return await withRetry((): Promise<string> => client.file(key).text(), retryOptions);
      } catch (error: unknown) {
        if (isNotFoundError(error)) {
          return null;
        }
        throw error;
      }
    },
    list: (prefix?: string): Promise<readonly R2ObjectInfo[]> => listAll(prefix),
    putText: async (key: string, content: string, contentType: string): Promise<void> => {
      await withRetry(async (): Promise<void> => {
        await client.file(key).write(content, { type: contentType });
      }, retryOptions);
    }
  };
}

export {
  DEFAULT_IO_CONCURRENCY,
  DEFAULT_RETRY_ATTEMPTS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  createR2ObjectStore,
  deleteIdempotent,
  isNotFoundError,
  isRetryableR2Error,
  readR2ConfigFromEnv,
  requireEnv,
  runAsyncLoop,
  runBounded,
  runBoundedSettled,
  withRetry
};
export type {
  EnvMap,
  ObjectStore,
  R2Config,
  R2ObjectInfo,
  RetryOptions,
  SettledOutcome
} from "./types.ts";
