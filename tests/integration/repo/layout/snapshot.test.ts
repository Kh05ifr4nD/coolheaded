import {
  EXECUTABLE_MODE,
  requiredToolPath,
  runLayoutErrorProbe,
  withTemporaryDirectory,
  writeRepositoryFixture
} from "./fixture.ts";
import { chmod, writeFile } from "node:fs/promises";
import { describe, it } from "bun:test";
import { assertEquals } from "coolheadedTestSupport/assert.ts";

describe("layout mutation detection", (): void => {
  it("reports a worktree schema change during validation", async (): Promise<void> => {
    await withTemporaryDirectory(async (root: string): Promise<void> => {
      const wrapper = `${root}/cue-wrapper`;
      const cue = requiredToolPath("COOLHEADED_CUE");
      await writeRepositoryFixture(root, { gitignore: "cue-wrapper\n" });
      await writeFile(
        wrapper,
        `#!/bin/sh\nif [ "$1" = vet ]; then printf "\\n" >> ${JSON.stringify(`${root}/layout.cue`)}; fi\nexec ${JSON.stringify(cue)} "$@"\n`
      );
      await chmod(wrapper, EXECUTABLE_MODE);
      const error = await runLayoutErrorProbe(root, wrapper);
      assertEquals(error["kind"], "snapshotChanged");
    });
  });
});
