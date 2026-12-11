import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { inSandbox } from "coolheadedTestSupport/sandbox.ts";
import { makeTemporaryFile } from "coolheadedTestSupport/temporaryFile.ts";

test("write tests can use temporary files but cannot access the checkout", async (): Promise<void> => {
  await inSandbox("write", import.meta.path, async (): Promise<void> => {
    const file = await makeTemporaryFile();
    try {
      await writeFile(file, "temporary");
      expect(await readFile(file, "utf8")).toBe("temporary");
    } finally {
      await rm(file);
    }
  });
});
