import { assertEquals, assertInstanceOf, assertRejects } from "coolheadedTestSupport/assert.ts";
import { describe, it } from "bun:test";
import { requiredToolPath, withTemporaryDirectory, writeRepositoryFixture } from "./fixture.ts";
import { commandOutput } from "coolheaded/repo/layout/command.ts";
import { realpath } from "node:fs/promises";
import { repositoryRoot } from "coolheaded/repo/layout/git.ts";

describe("layout process boundary", (): void => {
  it("uses configured Git and CUE executables", async (): Promise<void> => {
    const gitVersion = await commandOutput("git", ["--version"]);
    const cueVersion = await commandOutput("cue", ["version"]);
    assertEquals(gitVersion.startsWith("git version "), true);
    assertEquals(cueVersion.length > 0, true);
    assertEquals(await repositoryRoot(), await realpath("."));
  });

  it("classifies a missing configured executable before spawning", async (): Promise<void> => {
    const original = Bun.env["COOLHEADED_CUE"];
    try {
      Reflect.deleteProperty(Bun.env, "COOLHEADED_CUE");
      const error = await assertRejects((): Promise<string> => commandOutput("cue", ["version"]));
      assertInstanceOf(error, Error);
      assertEquals("kind" in error ? error.kind : undefined, "internalInvariant");
    } finally {
      Bun.env["COOLHEADED_CUE"] = original;
    }
  });

  it("retains nonzero tool exit details", async (): Promise<void> => {
    await withTemporaryDirectory(async (root: string): Promise<void> => {
      await writeRepositoryFixture(root);
      const tool = requiredToolPath("COOLHEADED_CUE");
      const original = Bun.env["COOLHEADED_CUE"];
      try {
        Bun.env["COOLHEADED_CUE"] = `${root}/missing-cue`;
        const error = await assertRejects((): Promise<string> => commandOutput("cue", ["version"]));
        assertInstanceOf(error, Error);
        assertEquals("kind" in error ? error.kind : undefined, "toolExecution");
        assertEquals("exitCode" in error ? typeof error.exitCode : "missing", "undefined");
      } finally {
        Bun.env["COOLHEADED_CUE"] = original ?? tool;
      }
    });
  });
});
