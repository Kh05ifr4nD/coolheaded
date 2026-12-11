import type {
  CommandRequest,
  CommandResult,
  CommandRunner
} from "coolheaded/core/commandRunner.ts";

class CommandStartError extends Error {
  public readonly request: CommandRequest;

  public constructor(request: CommandRequest, cause: unknown) {
    super(`Failed to start command: ${request.command.join(" ")}`, { cause });
    this.name = "CommandStartError";
    this.request = request;
  }
}

async function runBunCommand(request: CommandRequest): Promise<CommandResult> {
  try {
    const child = Bun.spawn([...request.command], {
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: { ...Bun.env, ...request.env } })
    });
    const [code, stderr, stdout] = await Promise.all([
      child.exited,
      new globalThis.Response(child.stderr).text(),
      new globalThis.Response(child.stdout).text()
    ]);

    return {
      code,
      stderr,
      stdout
    };
  } catch (error: unknown) {
    throw new CommandStartError(request, error);
  }
}

const bunCommandRunner = {
  run: runBunCommand
} satisfies CommandRunner;

export { CommandStartError, bunCommandRunner };
