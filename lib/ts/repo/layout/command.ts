import {
  inputDecodeError,
  internalInvariantError,
  isLayoutError,
  toolExecutionError
} from "coolheaded/repo/layout/model.ts";
import type { LayoutCommand } from "coolheaded/repo/layout/types.ts";

const ENVIRONMENT_VARIABLES = {
  cue: "COOLHEADED_CUE",
  git: "COOLHEADED_GIT"
} as const satisfies Readonly<Record<LayoutCommand, string>>;

function decodeUtf8(bytes: readonly number[], source: string): string {
  try {
    return new globalThis.TextDecoder("utf8", { fatal: true }).decode(Uint8Array.from(bytes));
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
  const environmentVariable = ENVIRONMENT_VARIABLES[command];
  const executable = Bun.env[environmentVariable];
  if (typeof executable !== "string" || !executable.startsWith("/")) {
    throw internalInvariantError(`${environmentVariable} must contain an absolute executable path`);
  }

  try {
    const child = Bun.spawn([executable, ...args], {
      env: { PATH: Bun.env["PATH"] ?? "" },
      ...(cwd === undefined ? {} : { cwd }),
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe"
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new globalThis.Response(child.stdout).bytes(),
      new globalThis.Response(child.stderr).bytes()
    ]);
    if (!successCodes.includes(code)) {
      const detail = decodeUtf8([...stderr], `${command} stderr`).trim();
      throw toolExecutionError(command, executable, args, code, detail);
    }
    return decodeUtf8([...stdout], `${command} stdout`);
  } catch (error: unknown) {
    if (isLayoutError(error)) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw toolExecutionError(command, executable, args, undefined, detail);
  }
}

export { commandOutput, decodeUtf8 };
