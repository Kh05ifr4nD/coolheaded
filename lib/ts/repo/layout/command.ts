import type { LayoutCommand, ToolIdentity } from "coolheaded/repo/layout/types.ts";
import {
  inputDecodeError,
  internalInvariantError,
  isLayoutError,
  toolExecutionError
} from "coolheaded/repo/layout/model.ts";
import { readFile } from "node:fs/promises";

const LAYOUT_COMMANDS = {
  cue: { environmentVariable: "COOLHEADED_CUE", versionArguments: ["version"] },
  git: { environmentVariable: "COOLHEADED_GIT", versionArguments: ["--version"] }
} as const satisfies Readonly<
  Record<
    LayoutCommand,
    Readonly<{ environmentVariable: string; versionArguments: readonly string[] }>
  >
>;

function resolveToolExecutable(command: LayoutCommand): string {
  const { environmentVariable } = LAYOUT_COMMANDS[command];
  const executable = Bun.env[environmentVariable];

  if (typeof executable !== "string" || executable.length === 0) {
    throw internalInvariantError(
      `${environmentVariable} must contain an absolute ${command} executable path`
    );
  }

  if (!executable.startsWith("/")) {
    throw internalInvariantError(
      `${environmentVariable} must contain an absolute ${command} executable path: ${executable}`
    );
  }

  return executable;
}

async function executeCommand(
  command: LayoutCommand,
  args: readonly string[],
  cwd: string | undefined
): Promise<
  Readonly<{
    executable: string;
    output: Readonly<{ code: number; stdout: Uint8Array; stderr: Uint8Array }>;
  }>
> {
  const executable = resolveToolExecutable(command);

  try {
    const child = Bun.spawn([executable, ...args], {
      env: { PATH: Bun.env["PATH"] ?? "" },
      ...(typeof cwd === "string" ? { cwd } : {}),
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe"
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new globalThis.Response(child.stdout).bytes(),
      new globalThis.Response(child.stderr).bytes()
    ]);
    return { executable, output: { code, stderr, stdout } };
  } catch (error: unknown) {
    if (isLayoutError(error)) {
      throw error;
    }

    const detail = error instanceof Error ? error.message : String(error);
    throw toolExecutionError(command, executable, args, undefined, detail);
  }
}

function decodeUtf8(bytes: readonly number[], source: string): string {
  try {
    const view = Uint8Array.from(bytes);
    return new globalThis.TextDecoder("utf8", { fatal: true }).decode(view);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw inputDecodeError(source, detail);
  }
}

async function commandOutput(
  command: LayoutCommand,
  args: readonly string[],
  cwd?: string,
  successCodes: readonly number[] = [0]
): Promise<string> {
  const { executable, output } = await executeCommand(command, args, cwd);

  if (successCodes.includes(output.code)) {
    return decodeUtf8([...output.stdout], `${command} stdout`);
  }

  const stderr = decodeUtf8([...output.stderr], `${command} stderr`).trim();
  throw toolExecutionError(command, executable, args, output.code, stderr);
}

async function digestBytes(bytes: Readonly<ArrayLike<number>>): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte: number): string =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

async function digestFile(path: string): Promise<string> {
  return await digestBytes(await readFile(path));
}

async function digestText(text: string): Promise<string> {
  return await digestBytes(new globalThis.TextEncoder().encode(text));
}

async function toolExecutableBytes(
  command: LayoutCommand,
  executable: string
): Promise<Uint8Array> {
  try {
    return await readFile(executable);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw toolExecutionError(command, executable, [], undefined, detail);
  }
}

async function toolIdentity(command: LayoutCommand): Promise<ToolIdentity> {
  const executable = resolveToolExecutable(command);
  const version = await commandOutput(command, LAYOUT_COMMANDS[command].versionArguments);
  const executableBytes = await toolExecutableBytes(command, executable);

  return {
    executable,
    sha256: await digestBytes(executableBytes),
    version: version.trim()
  };
}

async function bunToolIdentity(): Promise<ToolIdentity> {
  const executable = globalThis.process.execPath;
  const executableBytes = await readFile(executable);

  return {
    executable,
    sha256: await digestBytes(executableBytes),
    version: Bun.version
  };
}

export { commandOutput, bunToolIdentity, digestFile, digestText, toolIdentity };
