import { expect, test } from "bun:test";
import { inSandbox } from "coolheadedTestSupport/sandbox.ts";
import { readFile } from "node:fs/promises";
import { withTemporaryFile } from "coolheadedTestSupport/temporaryFile.ts";

test("write tests can use temporary files but cannot access the checkout", async (): Promise<void> => {
  await inSandbox("write", import.meta.path, async (): Promise<void> => {
    await withTemporaryFile("temporary", async (file): Promise<void> => {
      expect(await readFile(file, "utf8")).toBe("temporary");
    });
  });
});
