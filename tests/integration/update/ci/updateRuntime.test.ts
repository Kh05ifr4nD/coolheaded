import { CommandStartError, bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { assertEquals, assertInstanceOf, assertRejects } from "coolheadedTestSupport/assert.ts";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { test } from "bun:test";
import { tmpdir } from "node:os";

test("Bun command adapter preserves cwd environment and raw output", async (): Promise<void> => {
  const cwd = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  try {
    const realCwd = await realpath(cwd);
    const result = await bunCommandRunner.run({
      command: [
        process.execPath,
        "--eval",
        'console.log(process.cwd()); console.log(Bun.env["OVERLAY"]); console.log(Bun.env["PATH"] === undefined ? "no-path" : "has-path"); console.error("err"); process.exit(7)'
      ],
      cwd,
      env: { OVERLAY: "value" }
    });
    assertEquals(result, {
      code: 7,
      stderr: "err\n",
      stdout: `${realCwd}\nvalue\nhas-path\n`
    });
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("Bun command adapter wraps start failures with exact request", async (): Promise<void> => {
  const root = await mkdtemp(path.join(tmpdir(), "coolheaded-update-"));
  const request = {
    command: [process.execPath, "--eval", ""] as const,
    cwd: `${root}/missing`
  };
  try {
    const error = await assertRejects((): Promise<unknown> => bunCommandRunner.run(request));
    assertInstanceOf(error, CommandStartError);
    assertEquals(error.request, request);
    assertInstanceOf(error.cause, Error);
  } finally {
    await rm(root, { recursive: true });
  }
});
