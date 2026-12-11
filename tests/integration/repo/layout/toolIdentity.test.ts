import { EXECUTABLE_MODE, withTemporaryDirectory, writeRepositoryFixture } from "./fixture.ts";
import { actualToolEnvironment, runSnapshotProbe } from "./snapshotFixture.ts";
import { chmod, writeFile } from "node:fs/promises";
import { describe, it } from "bun:test";
import type { LayoutCommand } from "coolheaded/repo/layout/types.ts";
import { assertEquals } from "coolheadedTestSupport/assert.ts";
import { changedSnapshotComponents } from "coolheaded/repo/layout/check.ts";
import nodePath from "node:path";

type WrapperFixture = Readonly<{
  readonly firstPath: string;
  readonly secondPath: string;
  readonly statePath: string;
}>;

async function writeWrapperFixture(
  repositoryRoot: string,
  command: LayoutCommand
): Promise<WrapperFixture> {
  const tools = actualToolEnvironment();
  const statePath = nodePath.join(repositoryRoot, `${command}-version`);
  const firstPath = nodePath.join(repositoryRoot, `${command}-first`);
  const secondPath = nodePath.join(repositoryRoot, `${command}-second`);
  const versionArgument = command === "cue" ? "version" : "--version";
  const contents = `#!/bin/sh
if [ "$1" = ${JSON.stringify(versionArgument)} ]; then cat ${JSON.stringify(statePath)}; exit 0; fi
exec ${JSON.stringify(tools[command])} "$@"
`;
  await writeFile(statePath, "stable-version\n");
  await writeFile(firstPath, contents);
  await writeFile(secondPath, contents);
  await chmod(firstPath, EXECUTABLE_MODE);
  await chmod(secondPath, EXECUTABLE_MODE);
  return { firstPath, secondPath, statePath };
}

describe("Git and CUE tool identity", (): void => {
  for (const command of ["cue", "git"] as const) {
    it(`isolates ${command} executable, version, and digest changes`, async (): Promise<void> => {
      await withTemporaryDirectory(async (repositoryRoot: string): Promise<void> => {
        await writeRepositoryFixture(repositoryRoot, {
          gitignore: `${command}-first\n${command}-second\n${command}-version\n`
        });
        const wrapper = await writeWrapperFixture(repositoryRoot, command);
        const actualTools = actualToolEnvironment();
        const firstTools = { ...actualTools, [command]: wrapper.firstPath };
        const first = await runSnapshotProbe(repositoryRoot, firstTools);
        const pathChanged = await runSnapshotProbe(repositoryRoot, {
          ...actualTools,
          [command]: wrapper.secondPath
        });
        assertEquals(changedSnapshotComponents(first, pathChanged), [
          `tools.${command}.executable`
        ]);

        await writeFile(wrapper.statePath, "changed-version\n");
        const versionChanged = await runSnapshotProbe(repositoryRoot, firstTools);
        assertEquals(changedSnapshotComponents(first, versionChanged), [
          `tools.${command}.version`
        ]);

        await writeFile(wrapper.statePath, "stable-version\n");
        await writeFile(wrapper.firstPath, "\n", { flag: "a" });
        const digestChanged = await runSnapshotProbe(repositoryRoot, firstTools);
        assertEquals(changedSnapshotComponents(first, digestChanged), [`tools.${command}.sha256`]);
      });
    });
  }
});
