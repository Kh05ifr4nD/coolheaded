import {
  EXECUTABLE_MODE,
  requiredToolPath,
  runLayoutErrorProbe,
  runProcess,
  withTemporaryDirectory,
  writeRepositoryFixture
} from "./fixture.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertStrictEquals
} from "coolheadedTestSupport/assert.ts";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { describe, expectTypeOf, it } from "bun:test";
import { changedSnapshotComponents } from "coolheaded/repo/layout/check.ts";
import nodePath from "node:path";
import { repositorySnapshot } from "coolheaded/repo/layout/git.ts";
import { snapshotChangedError } from "coolheaded/repo/layout/model.ts";
import { tmpdir } from "node:os";

type RepositorySnapshot = Parameters<typeof changedSnapshotComponents>[0];
type SnapshotChangedComponent = ReturnType<typeof changedSnapshotComponents>[number];
type ToolIdentity = RepositorySnapshot["tools"]["cue"];

const COMPONENTS = [
  "enumerationSha256",
  "layoutSha256",
  "head",
  "indexTree",
  "tools.cue.executable",
  "tools.cue.version",
  "tools.cue.sha256",
  "tools.bun.executable",
  "tools.bun.version",
  "tools.bun.sha256",
  "tools.git.executable",
  "tools.git.version",
  "tools.git.sha256"
] as const satisfies readonly SnapshotChangedComponent[];
expectTypeOf<
  Exclude<SnapshotChangedComponent, (typeof COMPONENTS)[number]> extends never ? true : false
>().toEqualTypeOf<true>();
type SnapshotShapeComponent =
  | Exclude<keyof RepositorySnapshot, "tools">
  | `tools.${keyof RepositorySnapshot["tools"]}.${keyof ToolIdentity}`;
expectTypeOf<
  Exclude<SnapshotShapeComponent, SnapshotChangedComponent> extends never ? true : false
>().toEqualTypeOf<true>();
expectTypeOf<
  Exclude<SnapshotChangedComponent, SnapshotShapeComponent> extends never ? true : false
>().toEqualTypeOf<true>();

const TOOLS = {
  bun: { executable: "/bun", sha256: "bun-sha", version: "bun-version" },
  cue: { executable: "/cue", sha256: "cue-sha", version: "cue-version" },
  git: { executable: "/git", sha256: "git-sha", version: "git-version" }
} as const satisfies Readonly<Record<"cue" | "bun" | "git", ToolIdentity>>;

const SNAPSHOT = {
  enumerationSha256: "enumeration",
  head: "head",
  indexTree: "index",
  layoutSha256: "layout",
  tools: TOOLS
} as const satisfies RepositorySnapshot;

function changedSnapshot(component: SnapshotChangedComponent): RepositorySnapshot {
  if (component.startsWith("tools.")) {
    const [, command, field] = component.split(".");
    if (
      (command === "cue" || command === "bun" || command === "git") &&
      (field === "executable" || field === "version" || field === "sha256")
    ) {
      return {
        ...SNAPSHOT,
        tools: {
          ...TOOLS,
          [command]: { ...TOOLS[command], [field]: `${TOOLS[command][field]}-changed` }
        }
      };
    }
  }

  if (
    component === "enumerationSha256" ||
    component === "layoutSha256" ||
    component === "head" ||
    component === "indexTree"
  ) {
    return { ...SNAPSHOT, [component]: `${SNAPSHOT[component]}-changed` };
  }

  throw new Error(`unknown snapshot component: ${component}`);
}

async function executableSha256(executable: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", await readFile(executable));
  return Array.from(new Uint8Array(digest), (byte: number): string =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

async function executableVersion(executable: string, args: readonly string[]): Promise<string> {
  const output = await runProcess(executable, { args: [...args] });
  assertEquals(output.success, true);
  return new globalThis.TextDecoder().decode(output.stdout).trim();
}

describe("snapshot identity", (): void => {
  it("constructs exact snapshot change errors", (): void => {
    const changedComponents: readonly SnapshotChangedComponent[] = ["head"];
    const error = snapshotChangedError("before", "after", changedComponents);

    assertInstanceOf(error, Error);
    assertEquals(error.message, "repository changed while layout was being checked");
    assertEquals(error.kind, "snapshotChanged");
    assertEquals(error.name, "SnapshotChangedError");
    assertEquals(error.beforeFingerprint, "before");
    assertEquals(error.afterFingerprint, "after");
    assertStrictEquals(error.changedComponents, changedComponents);
  });

  it("attributes every changed component exactly", (): void => {
    for (const component of COMPONENTS) {
      assertEquals(changedSnapshotComponents(SNAPSHOT, changedSnapshot(component)), [component]);
    }
  });

  it("acquires actual tool executables, versions, and digests", async (): Promise<void> => {
    await withTemporaryDirectory(async (repositoryRoot: string): Promise<void> => {
      await writeRepositoryFixture(repositoryRoot);
      const snapshot = await repositorySnapshot(repositoryRoot, {
        indexPaths: [".gitignore", "layout.cue"],
        visiblePaths: []
      });

      assertEquals(snapshot.tools.bun.executable, globalThis.process.execPath);
      assertEquals(snapshot.tools.bun.version, Bun.version);
      assertEquals(snapshot.tools.bun.sha256, await executableSha256(globalThis.process.execPath));
      await Promise.all(
        (
          [
            ["cue", "COOLHEADED_CUE", ["version"]],
            ["git", "COOLHEADED_GIT", ["--version"]]
          ] as const
        ).map(async ([command, environmentVariable, versionArgs]): Promise<void> => {
          const executable = requiredToolPath(environmentVariable);
          assertEquals(snapshot.tools[command].executable, executable);
          assertEquals(
            snapshot.tools[command].version,
            await executableVersion(executable, versionArgs)
          );
          assertEquals(snapshot.tools[command].sha256, await executableSha256(executable));
        })
      );
    });
  });

  it("attributes a real mid-check layout mutation", async (): Promise<void> => {
    await withTemporaryDirectory(async (repositoryRoot: string): Promise<void> => {
      const stateRoot = await mkdtemp(nodePath.join(tmpdir(), "coolheaded-snapshot-state-"));
      const wrapperPath = `${repositoryRoot}/wrapper`;
      const originalCue = requiredToolPath("COOLHEADED_CUE");
      try {
        await writeRepositoryFixture(repositoryRoot, { gitignore: "wrapper\n" });
        await writeFile(
          wrapperPath,
          `#!/bin/sh
state=${JSON.stringify(`${stateRoot}/changed`)}
if [ "$1" = "vet" ] && [ ! -f "$state" ]; then
  printf "\\n" >> ${JSON.stringify(`${repositoryRoot}/layout.cue`)}
  touch "$state"
fi
exec ${JSON.stringify(originalCue)} "$@"
`
        );
        await chmod(wrapperPath, EXECUTABLE_MODE);
        const error = await runLayoutErrorProbe(repositoryRoot, wrapperPath);
        assertEquals(error["kind"], "snapshotChanged", JSON.stringify(error));
        assertEquals(error["changedComponents"], ["layoutSha256"]);
      } finally {
        await rm(stateRoot, { recursive: true });
      }
    });
  });
});
