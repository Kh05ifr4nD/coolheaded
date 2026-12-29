import {
  REPOSITORY_ROOT_PATH,
  requiredToolPath,
  runGit,
  runProcess,
  withTemporaryDirectory,
  writeRepositoryFixture
} from "./fixture.ts";
import { assertEquals, assertRejects, assertThrows } from "coolheadedTestSupport/assert.ts";
import { describe, it } from "bun:test";
import { checkLayout } from "coolheaded/repo/layout/check.ts";
import { gitPathsFrom } from "coolheaded/repo/layout/git.ts";
import { layout } from "coolheaded/repo/layout/model.ts";
import nodePath from "node:path";
import { writeFile } from "node:fs/promises";

async function layoutPathConforms(paths: readonly string[]): Promise<boolean> {
  return await withTemporaryDirectory(async (directoryPath: string): Promise<boolean> => {
    const tracked = await gitPathsFrom(REPOSITORY_ROOT_PATH, ["--cached"]);
    const candidatePath = nodePath.join(directoryPath, "layout.json");
    await writeFile(candidatePath, `${JSON.stringify(layout([...tracked, ...paths]), null, 2)}\n`);
    const output = await runProcess(requiredToolPath("COOLHEADED_CUE"), {
      args: [
        "vet",
        nodePath.join(REPOSITORY_ROOT_PATH, "layout.cue"),
        candidatePath,
        "-d",
        "#Layout"
      ],
      cwd: REPOSITORY_ROOT_PATH,
      env: { PATH: Bun.env["PATH"] ?? "" }
    });
    return output.success;
  });
}

describe("tree conformance boundaries", (): void => {
  it("uses generic source layout rules instead of a file manifest", async (): Promise<void> => {
    assertEquals(await layoutPathConforms(["lib/ts/repo/newModule.ts"]), true);
    assertEquals(await layoutPathConforms(["lib/ts/repo/new_module.ts"]), false);
    assertEquals(await layoutPathConforms([".vscode/settings.json"]), false);
  });

  it("uses one recursive directory shape for every repository directory", async (): Promise<void> => {
    assertEquals(
      await layoutPathConforms([
        "flake/newGuide.md",
        "homeModules/newGuide.md",
        "lib/newArea/newGuide.md",
        "tests/newGuide.md"
      ]),
      true
    );
  });

  it("rejects invalid and conflicting git paths", (): void => {
    assertThrows((): void => void layout([""]), Error, "Invalid git path");
    assertThrows(
      (): void => void layout(["tree/leaf.ts", "tree"]),
      Error,
      "Git path conflicts with directory"
    );
    assertThrows(
      (): void => void layout(["leaf.ts", "leaf.ts/child"]),
      Error,
      "Git path conflicts with file"
    );
  });

  it("validates tracked paths regardless of ignore rules", async (): Promise<void> => {
    await withTemporaryDirectory(async (repositoryRoot: string): Promise<void> => {
      await writeRepositoryFixture(repositoryRoot, {
        fields: '\t"tracked.ts"!: #RegularFile',
        files: [{ contents: "export {};\n", path: "tracked.ts" }],
        gitignore: "tracked.ts\n"
      });
      await runGit(repositoryRoot, ["add", "-f", "tracked.ts"]);

      await checkLayout(repositoryRoot);
    });
  });

  it("rejects an extra visible file", async (): Promise<void> => {
    await withTemporaryDirectory(async (repositoryRoot: string): Promise<void> => {
      await writeRepositoryFixture(repositoryRoot, {
        files: [{ contents: "export {};\n", path: "extra.ts" }]
      });

      await assertRejects((): Promise<void> => checkLayout(repositoryRoot), Error, "extra.ts");
    });
  });

  it("rejects a missing required file", async (): Promise<void> => {
    await withTemporaryDirectory(async (repositoryRoot: string): Promise<void> => {
      await writeRepositoryFixture(repositoryRoot, {
        fields: '\t"required.ts"!: #RegularFile'
      });

      await assertRejects((): Promise<void> => checkLayout(repositoryRoot), Error, "required.ts");
    });
  });

  it("uses the staged CUE schema for indexed paths", async (): Promise<void> => {
    await withTemporaryDirectory(async (root: string): Promise<void> => {
      await writeRepositoryFixture(root);
      await writeFile(`${root}/staged.ts`, "export {};\n");
      await runGit(root, ["add", "staged.ts"]);
      const schema = await Bun.file(`${root}/layout.cue`).text();
      await writeFile(
        `${root}/layout.cue`,
        `${schema.replace("#Layout: {", '#Layout: {\n\t"staged.ts"?: #RegularFile')}\n`
      );

      await assertRejects(
        (): Promise<void> => checkLayout(root),
        Error,
        "git index does not conform"
      );
    });
  });

  it("uses the working CUE schema for visible paths", async (): Promise<void> => {
    await withTemporaryDirectory(async (root: string): Promise<void> => {
      await writeRepositoryFixture(root, { fields: '\t"extra.ts"?: #RegularFile\n' });
      await writeFile(`${root}/extra.ts`, "export {};\n");
      const schema = await Bun.file(`${root}/layout.cue`).text();
      await writeFile(`${root}/layout.cue`, schema.replace('\t"extra.ts"?: #RegularFile\n', ""));

      await assertRejects(
        (): Promise<void> => checkLayout(root),
        Error,
        "git visible files does not conform"
      );
    });
  });
});
