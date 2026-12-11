import { CommandStartError, bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import {
  EXECUTABLE_MODE,
  REPOSITORY_ROOT_PATH,
  requiredToolPath,
  runProcess,
  temporaryFile,
  withTemporaryDirectory,
  writeRepositoryFixture
} from "./fixture.ts";
import { assertEquals, assertInstanceOf, assertRejects } from "coolheadedTestSupport/assert.ts";
import { chmod, realpath, rm, stat, writeFile } from "node:fs/promises";
import { describe, it } from "bun:test";
import type { LayoutCommand } from "coolheaded/repo/layout/types.ts";
import type { Stats } from "node:fs";
import { commandOutput } from "coolheaded/repo/layout/command.ts";
import nodePath from "node:path";
import { repositoryRoot } from "coolheaded/repo/layout/git.ts";

type ToolCase = Readonly<{
  readonly command: LayoutCommand;
  readonly environmentVariable: "COOLHEADED_CUE" | "COOLHEADED_GIT";
  readonly versionArguments: readonly string[];
}>;

const TOOL_CASES = [
  {
    command: "cue",
    environmentVariable: "COOLHEADED_CUE",
    versionArguments: ["version"]
  },
  {
    command: "git",
    environmentVariable: "COOLHEADED_GIT",
    versionArguments: ["--version"]
  }
] as const satisfies readonly ToolCase[];
const PROBE_ERROR_EXIT_CODE = 19;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function toolError(tool: ToolCase, executable?: string): Promise<Error> {
  const original = requiredToolPath(tool.environmentVariable);
  try {
    if (executable === undefined) {
      Reflect.deleteProperty(Bun.env, tool.environmentVariable);
    } else {
      Bun.env[tool.environmentVariable] = executable;
    }
    const error = await assertRejects((): Promise<string> =>
      commandOutput(tool.command, tool.versionArguments)
    );
    assertInstanceOf(error, Error);
    return error;
  } finally {
    Bun.env[tool.environmentVariable] = original;
  }
}

async function nonexistentToolError(
  tool: ToolCase,
  executable: string
): Promise<Readonly<Record<string, unknown>>> {
  const probePath = await temporaryFile("coolheaded-tool-probe-");
  try {
    const commandModule = new globalThis.URL(
      "lib/ts/repo/layout/command.ts",
      new globalThis.URL(`file://${REPOSITORY_ROOT_PATH}/`)
    ).href;
    await writeFile(
      probePath,
      `import { commandOutput } from ${JSON.stringify(commandModule)};
try {
  await commandOutput(${JSON.stringify(tool.command)}, ${JSON.stringify(tool.versionArguments)});
  globalThis.process.exit(0);
} catch (error: unknown) {
  if (error instanceof Error) {
    console.log(JSON.stringify({ ...error, message: error.message, name: error.name }));
    globalThis.process.exit(19);
  }
  throw error;
}
`
    );
    const output = await runProcess(requiredToolPath("COOLHEADED_BUN"), {
      args: ["run", probePath],
      cwd: REPOSITORY_ROOT_PATH,
      env: {
        COOLHEADED_CUE: tool.command === "cue" ? executable : requiredToolPath("COOLHEADED_CUE"),
        COOLHEADED_GIT: tool.command === "git" ? executable : requiredToolPath("COOLHEADED_GIT"),
        PATH: Bun.env["PATH"] ?? ""
      }
    });
    if (output.code !== PROBE_ERROR_EXIT_CODE) {
      throw new Error(new globalThis.TextDecoder().decode(output.stderr).trim());
    }
    const value: unknown = JSON.parse(new globalThis.TextDecoder().decode(output.stdout));
    if (!isRecord(value)) {
      throw new Error("tool probe did not emit a structured error");
    }
    return value;
  } finally {
    await rm(nodePath.dirname(probePath), { recursive: true });
  }
}

describe("Layout tool process boundaries", (): void => {
  it("isolates subprocesses from loader environment variables", async (): Promise<void> => {
    await withTemporaryDirectory(async (directoryPath: string): Promise<void> => {
      await writeRepositoryFixture(directoryPath, { gitignore: "environment\n" });
      const environmentPath = `${directoryPath}/environment`;
      await writeFile(environmentPath, "LD_DYLD_PATH=/tmp/loader-path\n");
      const output = await runProcess(requiredToolPath("COOLHEADED_BUN"), {
        args: [
          "run",
          `--env-file=${environmentPath}`,
          `${REPOSITORY_ROOT_PATH}/lib/ts/repo/layout.ts`
        ],
        cwd: directoryPath,
        env: {
          COOLHEADED_CUE: requiredToolPath("COOLHEADED_CUE"),
          COOLHEADED_GIT: requiredToolPath("COOLHEADED_GIT"),
          PATH: Bun.env["PATH"] ?? ""
        }
      });

      assertEquals(output.success, true, new globalThis.TextDecoder().decode(output.stderr).trim());
    });
  });

  it("uses absolute configured Git and CUE executables", async (): Promise<void> => {
    const gitVersion = await commandOutput("git", ["--version"]);
    const cueVersion = await commandOutput("cue", ["version"]);
    assertEquals(gitVersion.length > 0, true);
    assertEquals(cueVersion.length > 0, true);
    assertEquals(await repositoryRoot(), await realpath("."));
  });

  it("classifies missing, relative, and nonexistent configured tools", async (): Promise<void> => {
    await withTemporaryDirectory(async (directoryPath: string): Promise<void> => {
      const markerPath = `${directoryPath}/called`;
      await Promise.all(
        TOOL_CASES.map(async (tool: ToolCase): Promise<void> => {
          await writeFile(
            `${directoryPath}/${tool.command}`,
            `#!/bin/sh\ntouch ${JSON.stringify(markerPath)}\nexit 31\n`
          );
          await chmod(`${directoryPath}/${tool.command}`, EXECUTABLE_MODE);
        })
      );
      const originalPath = Bun.env["PATH"] ?? "";
      try {
        Bun.env["PATH"] = `${directoryPath}:${originalPath}`;
        await Promise.all(
          TOOL_CASES.map(async (tool: ToolCase): Promise<void> => {
            const missingError = await toolError(tool);
            assertEquals(
              "kind" in missingError ? missingError.kind : undefined,
              "internalInvariant"
            );
            const relativeError = await toolError(tool, tool.command);
            assertEquals(
              "kind" in relativeError ? relativeError.kind : undefined,
              "internalInvariant"
            );
            const executable = `${directoryPath}/missing-${tool.command}`;
            const error = await nonexistentToolError(tool, executable);
            assertEquals(error["kind"], "toolExecution");
            assertEquals(error["command"], tool.command);
            assertEquals(error["executable"], executable);
            assertEquals(error["args"], tool.versionArguments);
            assertEquals(typeof error["exitCode"], "undefined");
            assertEquals(typeof error["stderr"], "string");
            assertEquals(String(error["stderr"]).includes("ENOENT"), true);
            assertEquals(String(error["stderr"]).includes("NotCapable"), false);
          })
        );
        await assertRejects((): Promise<Readonly<Stats>> => stat(markerPath), Error, "ENOENT");
      } finally {
        Bun.env["PATH"] = originalPath;
      }
    });
  });
});

describe("Bun command runner", (): void => {
  it("preserves cwd, inherited environment, overrides, and captured output", async (): Promise<void> => {
    await withTemporaryDirectory(async (directory: string): Promise<void> => {
      const output = await bunCommandRunner.run({
        command: [
          requiredToolPath("COOLHEADED_BUN"),
          "-e",
          'console.log(JSON.stringify([process.cwd(), Bun.env.COOLHEADED_TEST_VALUE, Bun.env.PATH])); console.error("stderr sentinel");'
        ],
        cwd: directory,
        env: { COOLHEADED_TEST_VALUE: "override sentinel" }
      });
      assertEquals(output.code, 0);
      assertEquals(JSON.parse(output.stdout), [
        await realpath(directory),
        "override sentinel",
        Bun.env["PATH"]
      ]);
      assertEquals(output.stderr, "stderr sentinel\n");
    });
  });

  it("preserves nonzero exit status and signal termination", async (): Promise<void> => {
    const failed = await bunCommandRunner.run({
      command: [requiredToolPath("COOLHEADED_BUN"), "-e", "process.exit(19)"]
    });
    assertEquals(failed.code, PROBE_ERROR_EXIT_CODE);
    const terminated = await bunCommandRunner.run({ command: ["/bin/sh", "-c", "kill -TERM $$"] });
    const signalExitCode = 143;
    assertEquals(terminated.code, signalExitCode);
  });

  it("classifies startup failures with the original request", async (): Promise<void> => {
    const request = { command: ["/coolheaded-missing-executable"] } as const;
    const error = await assertRejects(
      (): Promise<unknown> => bunCommandRunner.run(request),
      CommandStartError
    );
    assertInstanceOf(error, CommandStartError);
    assertEquals(error.request, request);
  });
});
