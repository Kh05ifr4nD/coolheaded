import { readFile, writeFile } from "node:fs/promises";
import { assertRejects } from "coolheadedTestSupport/assert.ts";
import { expect } from "bun:test";
import path from "node:path";

async function expectDenied(action: () => Promise<unknown>): Promise<void> {
  const error = await assertRejects(action);
  expect(error).toHaveProperty("code");
  if (error instanceof Error && "code" in error) {
    expect(error.code).toMatch(/^E(?:ACCES|PERM)$/u);
  }
}

async function inSandbox(
  mode: "pure" | "write",
  file: string,
  probe: () => Promise<void>
): Promise<void> {
  const repository = Bun.env["COOLHEADED_TEST_ROOT"];
  if (repository === undefined) {
    const child = Bun.spawn(["coolheaded-test", mode, `./${path.relative(".", file)}`], {
      stderr: "inherit",
      stdout: "inherit"
    });
    expect(await child.exited).toBe(0);
    return;
  }
  const manifest = path.join(repository, "package.json");
  await expectDenied(() => readFile(manifest));
  await expectDenied(() =>
    writeFile(path.join(repository, ".permissionProbe"), "", { flag: "wx" })
  );
  await probe();
}

export { expectDenied, inSandbox };
