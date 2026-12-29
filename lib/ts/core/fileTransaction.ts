import { copyFile, rename, rm } from "node:fs/promises";
import nodePath from "node:path";

interface FileOperations {
  readonly copy: (from: string, to: string) => Promise<void>;
  readonly remove: (path: string) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly write: (path: string, contents: string) => Promise<void>;
}

const localFiles: FileOperations = {
  copy: copyFile,
  remove: (path): Promise<void> => rm(path, { force: true }),
  rename,
  write: async (path, contents): Promise<void> => {
    await Bun.write(path, contents);
  }
};

// Finish every operation before cleanup, even when a sibling fails early.
async function settle(
  operations: readonly Readonly<Promise<void>>[],
  cause?: unknown
): Promise<void> {
  const results = await Promise.allSettled(operations);
  const errors = results.flatMap((result: Readonly<PromiseSettledResult<void>>): unknown[] =>
    result.status === "rejected" ? [result.reason] : []
  );
  if (errors.length > 0) {
    const detail = errors.map(String).join("\n");
    if (cause !== undefined) {
      throw new AggregateError(
        [cause, ...errors],
        `Write failed: ${cause instanceof Error ? cause.message : "unknown failure"}. Recovery failed: ${detail}`,
        { cause }
      );
    }
    throw new AggregateError(errors, detail);
  }
}

async function replaceFiles(
  files: Readonly<Record<string, string>>,
  operations: FileOperations = localFiles
): Promise<void> {
  const id = globalThis.crypto.randomUUID();
  const entries = await Promise.all(
    Object.entries(files).map(
      async ([path, contents]: readonly [string, string]) =>
        ({
          backup: (await Bun.file(path).exists()) ? `${path}.${id}.backup.tmp` : null,
          contents,
          path,
          pin: nodePath.basename(path) === "pin.json",
          staged: `${path}.${id}.tmp`
        }) as const
    )
  );
  const attempted = new Set<string>();
  async function commit(pin: boolean): Promise<void> {
    const batch = entries.filter((entry) => entry.pin === pin);
    await settle(
      batch.map(async ({ path, staged }): Promise<void> => {
        attempted.add(path);
        await operations.rename(staged, path);
      })
    );
  }
  try {
    await settle(
      entries.map(async ({ backup, contents, path, staged }): Promise<void> => {
        if (backup !== null) {
          await operations.copy(path, backup);
        }
        await operations.write(staged, contents);
      })
    );
    // A new pin is authoritative only after every companion file has been replaced.
    await commit(false);
    await commit(true);
  } catch (error: unknown) {
    await settle(
      entries.map(async ({ backup, path, staged }): Promise<void> => {
        if (attempted.has(path)) {
          await (backup === null ? operations.remove(path) : operations.rename(backup, path));
        } else if (backup !== null) {
          await operations.remove(backup);
        }
        await operations.remove(staged);
      }),
      error
    );
    throw error;
  }
  try {
    await settle(
      entries.flatMap(({ backup }) => (backup === null ? [] : [operations.remove(backup)]))
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Files committed. Backup cleanup failed: ${detail}`, { cause: error });
  }
}

export { replaceFiles };
