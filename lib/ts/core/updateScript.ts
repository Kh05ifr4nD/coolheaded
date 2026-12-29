import { Cause, Effect, Exit } from "effect";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { fileURLToPath } from "node:url";
import { isRecord } from "coolheaded/core/record.ts";
import { replaceFiles } from "coolheaded/core/fileTransaction.ts";
import { semverVersionScheme } from "coolheaded/core/version.ts";

type VersionScheme = typeof semverVersionScheme;

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

class UpdateError extends Error {
  public override readonly name = "UpdateError";

  public constructor(message: string) {
    super(message);
  }
}

function scriptPath(relativePath: string, moduleUrl: string): string {
  return fileURLToPath(new globalThis.URL(relativePath, moduleUrl));
}

function writeTextFiles(
  files: Readonly<Record<string, string>>,
  operations?: Parameters<typeof replaceFiles>[1]
): Effect.Effect<void, UpdateError> {
  return Effect.tryPromise({
    catch: (error: unknown): UpdateError => new UpdateError(errorMessage(error)),
    try: (): Promise<void> => replaceFiles(files, operations)
  });
}

function writeTextFile(path: string, contents: string): Effect.Effect<void, UpdateError> {
  return writeTextFiles({ [path]: contents });
}

function readTextFile(path: string): Effect.Effect<string, UpdateError> {
  return Effect.tryPromise({
    catch(error: unknown): UpdateError {
      if (error instanceof UpdateError) {
        return error;
      }

      return new UpdateError(`Failed to read ${path}`);
    },
    try: (): Promise<string> => Bun.file(path).text()
  });
}

function validVersion(
  version: string,
  source: string,
  versionScheme: VersionScheme
): Effect.Effect<string, UpdateError> {
  return versionScheme.isValid(version)
    ? Effect.succeed(version)
    : Effect.fail(
        new UpdateError(`${source} is not valid ${versionScheme.description}: ${version}`)
      );
}

function currentPinVersion(
  pinPath: string,
  versionScheme: VersionScheme
): Effect.Effect<string, UpdateError> {
  return Effect.flatMap(
    readTextFile(pinPath),
    (contents: string): Effect.Effect<string, UpdateError> =>
      Effect.flatMap(
        Effect.try({
          catch: (): UpdateError => new UpdateError(`Failed to parse ${pinPath}`),
          try: (): unknown => JSON.parse(contents)
        }),
        (pin: unknown): Effect.Effect<string, UpdateError> => {
          if (!isRecord(pin) || typeof pin["version"] !== "string" || pin["version"].length === 0) {
            return Effect.fail(new UpdateError(`${pinPath} does not contain a string version`));
          }

          return validVersion(pin["version"], `${pinPath} version`, versionScheme);
        }
      )
  );
}

function newerPinVersion(
  currentVersion: string,
  candidateVersion: string,
  versionScheme: VersionScheme = semverVersionScheme
): string | undefined {
  return versionScheme.compare(currentVersion, candidateVersion) < 0 ? candidateVersion : undefined;
}

function requestedOrNewerPinVersion<LatestError extends Error>(
  args: readonly string[],
  latestVersion: () => Effect.Effect<string, LatestError>,
  pinPath: string,
  versionScheme: VersionScheme = semverVersionScheme
): Effect.Effect<string | undefined, LatestError | UpdateError> {
  const [version] = args;

  if (typeof version === "string" && version.length > 0) {
    return validVersion(version, "Requested version", versionScheme);
  }

  return Effect.flatMap(currentPinVersion(pinPath, versionScheme), (currentVersion: string) =>
    Effect.flatMap(latestVersion(), (candidateVersion: string) =>
      Effect.map(
        validVersion(candidateVersion, "Latest version", versionScheme),
        (validCandidateVersion: string): string | undefined =>
          newerPinVersion(currentVersion, validCandidateVersion, versionScheme)
      )
    )
  );
}

function updateNewerPinVersion<LatestError extends Error, UpdateVersionError extends Error>(
  args: readonly string[],
  latestVersion: () => Effect.Effect<string, LatestError>,
  pinPath: string,
  updateVersion: (version: string) => Effect.Effect<void, UpdateVersionError>,
  versionScheme: VersionScheme = semverVersionScheme
): Effect.Effect<void, LatestError | UpdateError | UpdateVersionError> {
  return Effect.flatMap(
    requestedOrNewerPinVersion(args, latestVersion, pinPath, versionScheme),
    (version: string | undefined): Effect.Effect<void, UpdateError | UpdateVersionError> =>
      version === undefined ? Effect.void : updateVersion(version)
  );
}

function commandOutput(
  runner: CommandRunner,
  command: string,
  args: readonly string[],
  cwd?: string
): Effect.Effect<string, UpdateError> {
  return Effect.tryPromise({
    catch(error: unknown): UpdateError {
      if (error instanceof UpdateError) {
        return error;
      }

      return new UpdateError(`Failed to run ${command}`);
    },
    async try(): Promise<string> {
      const output = await runner.run({
        command: [command, ...args],
        ...(typeof cwd === "string" ? { cwd } : {})
      });

      if (output.code !== 0) {
        const stderr = output.stderr.trim();
        throw new UpdateError(
          `Failed to run ${command}: exit ${output.code}${stderr.length === 0 ? "" : `: ${stderr}`}`
        );
      }

      return output.stdout.trim();
    }
  });
}

async function reportError(error: string): Promise<void> {
  const encodedError = new globalThis.TextEncoder().encode(`${error}\n`);
  await Bun.write(Bun.stderr, encodedError);
  globalThis.process.exitCode = 1;
}

async function runUpdateScript(
  moduleUrl: string,
  program: (args: readonly string[], runner: CommandRunner) => Effect.Effect<void, Error>
): Promise<void> {
  if (Bun.main === fileURLToPath(moduleUrl)) {
    const updateEffect = Effect.suspend(() => program(Bun.argv.slice(2), bunCommandRunner));
    const exit = await Effect.runPromiseExit(updateEffect);
    if (Exit.isFailure(exit)) {
      await reportError(Cause.pretty(exit.cause));
    }
  }
}

export {
  commandOutput,
  newerPinVersion,
  readTextFile,
  requestedOrNewerPinVersion,
  runUpdateScript,
  scriptPath,
  UpdateError,
  updateNewerPinVersion,
  writeTextFile,
  writeTextFiles
};
