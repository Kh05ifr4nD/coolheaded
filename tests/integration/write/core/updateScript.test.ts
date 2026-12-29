import { assertAsyncProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { assertEquals, assertStringIncludes } from "coolheadedTestSupport/assert.ts";
import { copyFile, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { Effect } from "effect";
import fc from "fast-check";
import path from "node:path";
import { test } from "bun:test";
import { tmpdir } from "node:os";
import { writeTextFiles } from "coolheaded/core/updateScript.ts";

const TRANSACTION_STEPS = 8;
const PHASES = ["before", "after"] as const;
const PROPERTY_NAME = "generated update contents are committed with the pin last";

interface Failure {
  readonly index: number;
  readonly phase: (typeof PHASES)[number];
}

class Fault {
  #index = 0;
  readonly #failure: Readonly<Failure> | undefined;

  public constructor(failure?: Readonly<Failure>) {
    this.#failure = failure;
  }

  public async run(operation: () => Promise<void>): Promise<void> {
    const index = this.#index;
    this.#index += 1;
    if (index === this.#failure?.index && this.#failure.phase === "before") {
      throw new Error("injected failure before operation");
    }
    await operation();
    if (index === this.#failure?.index && this.#failure.phase === "after") {
      throw new Error("injected failure after operation");
    }
  }
}

function operations(
  fault: Readonly<Fault>,
  recordRename: (destination: string) => void
): NonNullable<Parameters<typeof writeTextFiles>[1]> {
  return {
    copy: (from: string, to: string): Promise<void> =>
      fault.run(async (): Promise<void> => {
        await copyFile(from, to);
      }),
    remove: (file: string): Promise<void> => rm(file, { force: true }),
    rename: (from: string, to: string): Promise<void> =>
      fault.run(async (): Promise<void> => {
        await rename(from, to);
        recordRename(to);
      }),
    write: (file: string, contents: string): Promise<void> =>
      fault.run(async (): Promise<void> => {
        await writeFile(file, contents);
      })
  };
}

async function checkTransaction(
  contents: readonly [string, string, string],
  failure: Readonly<Failure>
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const first = path.join(directory, "first.txt");
  const second = path.join(directory, "second.txt");
  const pin = path.join(directory, "pin.json");
  const updates = Object.fromEntries([
    [pin, contents[2]],
    [first, contents[0]],
    [second, contents[1]]
  ]);
  try {
    await writeFile(first, "original first");
    await writeFile(pin, "original pin");

    const failed = writeTextFiles(
      updates,
      operations(new Fault(failure), (): void => undefined)
    );
    await Effect.runPromise(Effect.flip(failed));
    assertEquals(await readFile(first, "utf8"), "original first");
    assertEquals(await readFile(pin, "utf8"), "original pin");
    const restoredEntries = await readdir(directory);
    assertEquals(restoredEntries.toSorted(), ["first.txt", "pin.json"]);
    const renames: string[] = [];
    const recording = operations(new Fault(), (destination): void => {
      renames.push(destination);
    });
    await Effect.runPromise(writeTextFiles(updates, recording));
    assertEquals(renames.at(-1), pin);
    const reads = [first, second, pin].map((file) => readFile(file, "utf8"));
    const actualContents = await Promise.all(reads);
    assertEquals(actualContents, contents);
    const finalEntries = await readdir(directory);
    assertEquals(finalEntries.toSorted(), ["first.txt", "pin.json", "second.txt"]);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

test("every staging and replacement failure rolls back and permits retry", async (): Promise<void> => {
  const cases = PHASES.flatMap((phase) =>
    Array.from({ length: TRANSACTION_STEPS }, (_unusedValue, index) =>
      checkTransaction(["new first", "new second", "new pin"], { index, phase })
    )
  );
  await Promise.all(cases);
});

test(PROPERTY_NAME, async (): Promise<void> => {
  const text = fc.string();
  const index = fc.integer({ max: TRANSACTION_STEPS - 1, min: 0 });
  const phase = fc.constantFrom(...PHASES);
  const contents = fc.tuple(text, text, text, index, phase);
  const property = fc.asyncProperty(
    contents,
    (
      generated: readonly [string, string, string, number, (typeof PHASES)[number]]
    ): Promise<void> => {
      const [first, second, pin, failureIndex, failurePhase] = generated;
      return checkTransaction([first, second, pin], { index: failureIndex, phase: failurePhase });
    }
  );
  await assertAsyncProperty(
    defineReplayTarget("tests/integration/write/core/updateScript.test.ts", PROPERTY_NAME),
    property
  );
});

test("a failed backup cleanup reports that the new pin is already committed", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const pin = path.join(directory, "pin.json");
  try {
    await writeFile(pin, "old");
    const files = {
      ...operations(new Fault(), (): void => undefined),
      remove: (file: string): Promise<void> => {
        throw new Error(`cannot remove ${file}`);
      }
    };
    const failure = await Effect.runPromise(Effect.flip(writeTextFiles({ [pin]: "new" }, files)));
    assertStringIncludes(failure.message, "Files committed. Backup cleanup failed");
    assertStringIncludes(failure.message, ".backup.tmp");
    assertEquals(await readFile(pin, "utf8"), "new");
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
