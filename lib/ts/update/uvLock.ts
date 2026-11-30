import {
  UpdateError,
  commandOutput,
  updateNewerPinVersion,
  writeTextFile
} from "coolheaded/core/updateScript.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { Effect } from "effect";
import { withTemporaryDirectory } from "coolheaded/core/temporaryDirectory.ts";
import { writePinJson } from "coolheaded/pin/json.ts";

interface UvLockProjectSection {
  readonly dependencies: readonly string[];
  readonly name: string;
  readonly "optional-dependencies"?: Readonly<Record<string, readonly string[]>>;
  readonly "requires-python": string;
  readonly version: string;
}

interface UvLockToolSection {
  readonly "constraint-dependencies"?: readonly string[];
  readonly environments: readonly string[];
  readonly "extra-build-dependencies"?: Readonly<Record<string, readonly string[]>>;
}

interface UvLockSpec {
  readonly project: UvLockProjectSection;
  readonly tool: Readonly<{ uv: UvLockToolSection }>;
}

interface FlakeUvLockUpdate {
  readonly args: readonly string[];
  readonly latestVersion: () => Effect.Effect<string, Error>;
  readonly packageName: string;
  readonly pinFilePath: string;
  readonly repositoryRootPath: string;
  readonly runner: CommandRunner;
  readonly uvLockFilePath: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown): boolean => typeof item === "string");
}

function isStringArrayRecord(value: unknown): value is Readonly<Record<string, readonly string[]>> {
  return (
    isRecord(value) && Object.values(value).every((entry: unknown): boolean => isStringArray(entry))
  );
}

function parseProjectSection(value: unknown, source: string): UvLockProjectSection {
  if (!isRecord(value)) {
    throw new UpdateError(`Invalid UV lock project spec from ${source}`);
  }
  const {
    dependencies,
    name,
    "optional-dependencies": optionalDependencies,
    "requires-python": requiresPython,
    version
  } = value;
  if (
    typeof name !== "string" ||
    typeof version !== "string" ||
    typeof requiresPython !== "string" ||
    !isStringArray(dependencies) ||
    (optionalDependencies !== undefined && !isStringArrayRecord(optionalDependencies))
  ) {
    throw new UpdateError(`Invalid UV lock project spec from ${source}`);
  }
  return optionalDependencies === undefined
    ? { dependencies, name, "requires-python": requiresPython, version }
    : {
        dependencies,
        name,
        "optional-dependencies": optionalDependencies,
        "requires-python": requiresPython,
        version
      };
}

function parseToolUvSection(value: unknown, source: string): UvLockToolSection {
  if (!isRecord(value)) {
    throw new UpdateError(`Invalid UV lock tool.uv spec from ${source}`);
  }
  const {
    "constraint-dependencies": constraintDependencies,
    environments,
    "extra-build-dependencies": extraBuildDependencies
  } = value;
  if (
    !isStringArray(environments) ||
    (constraintDependencies !== undefined && !isStringArray(constraintDependencies)) ||
    (extraBuildDependencies !== undefined && !isStringArrayRecord(extraBuildDependencies))
  ) {
    throw new UpdateError(`Invalid UV lock tool.uv spec from ${source}`);
  }
  return {
    ...(constraintDependencies === undefined
      ? {}
      : { "constraint-dependencies": constraintDependencies }),
    environments,
    ...(extraBuildDependencies === undefined
      ? {}
      : { "extra-build-dependencies": extraBuildDependencies })
  };
}

function parseJsonRecord(rawJson: string, source: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) {
      throw new UpdateError(`Invalid UV lock spec from ${source}`);
    }
    return parsed;
  } catch (error: unknown) {
    if (error instanceof UpdateError) {
      throw error;
    }
    throw new UpdateError(`Invalid UV lock spec JSON from ${source}: ${String(error)}`);
  }
}

function parseUvLockSpec(rawJson: string, source: string): UvLockSpec {
  const parsed = parseJsonRecord(rawJson, source);
  if (!isRecord(parsed["tool"])) {
    throw new UpdateError(`Invalid UV lock spec from ${source}`);
  }
  return {
    project: parseProjectSection(parsed["project"], source),
    tool: {
      uv: parseToolUvSection(parsed["tool"]["uv"], source)
    }
  };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: readonly string[]): string {
  return `[${values.map((value: string): string => tomlString(value)).join(", ")}]`;
}

function tomlTableArrays(
  header: string,
  values: Readonly<Record<string, readonly string[]>> | undefined
): string {
  if (values === undefined || Object.keys(values).length === 0) {
    return "";
  }

  const entries = Object.entries(values)
    .toSorted(
      (
        [left]: readonly [string, readonly string[]],
        [right]: readonly [string, readonly string[]]
      ) => left.localeCompare(right)
    )
    .map(
      ([name, packages]: readonly [string, readonly string[]]): string =>
        `${name} = ${tomlArray(packages)}`
    )
    .join("\n");

  return `\n[${header}]\n${entries}\n`;
}

function uvProjectContents(spec: Readonly<UvLockSpec>): string {
  const { project, tool } = spec;
  const constraints =
    tool.uv["constraint-dependencies"] === undefined ||
    tool.uv["constraint-dependencies"].length === 0
      ? ""
      : `constraint-dependencies = ${tomlArray(tool.uv["constraint-dependencies"])}\n`;

  return `[project]
name = ${tomlString(project.name)}
version = ${tomlString(project.version)}
requires-python = ${tomlString(project["requires-python"])}
dependencies = ${tomlArray(project.dependencies)}
${tomlTableArrays("project.optional-dependencies", project["optional-dependencies"])}
[tool.uv]
environments = ${tomlArray(tool.uv.environments)}
${constraints}${tomlTableArrays("tool.uv.extra-build-dependencies", tool.uv["extra-build-dependencies"])}`;
}

function evaluateFlakeUvLockSpec(
  repositoryRootPath: string,
  packageName: string,
  version: string,
  runner: Readonly<CommandRunner>
): Effect.Effect<UvLockSpec, Error> {
  const installable = `.#${packageName}.uvLockSpec`;
  return Effect.flatMap(
    commandOutput(
      runner,
      "nix",
      ["eval", "--json", installable, "--apply", `spec: spec ${JSON.stringify(version)}`],
      repositoryRootPath
    ),
    (rawJson: string): Effect.Effect<UvLockSpec, Error> =>
      Effect.try({
        catch: (error: unknown): Error =>
          error instanceof Error ? error : new UpdateError(String(error)),
        try: (): UvLockSpec => parseUvLockSpec(rawJson, installable)
      })
  );
}

function generatedUvLock(
  repositoryRootPath: string,
  spec: Readonly<UvLockSpec>,
  runner: Readonly<CommandRunner>
): Effect.Effect<string, Error> {
  return withTemporaryDirectory((workspacePath: string): Effect.Effect<string, Error> =>
    Effect.zipRight(
      writeTextFile(`${workspacePath}/pyproject.toml`, uvProjectContents(spec)),
      Effect.zipRight(
        commandOutput(
          runner,
          "nix",
          [
            "run",
            "--inputs-from",
            repositoryRootPath,
            "nixpkgs#uv",
            "--",
            "lock",
            "--project",
            workspacePath,
            "--no-progress"
          ],
          repositoryRootPath
        ),
        commandOutput(runner, "cat", [`${workspacePath}/uv.lock`])
      )
    )
  );
}

function updateFlakeUvLock(options: Readonly<FlakeUvLockUpdate>): Effect.Effect<void, Error> {
  return updateNewerPinVersion(
    options.args,
    options.latestVersion,
    options.pinFilePath,
    (version: string): Effect.Effect<void, Error> =>
      Effect.flatMap(
        evaluateFlakeUvLockSpec(
          options.repositoryRootPath,
          options.packageName,
          version,
          options.runner
        ),
        (spec: Readonly<UvLockSpec>): Effect.Effect<void, Error> =>
          Effect.flatMap(
            generatedUvLock(options.repositoryRootPath, spec, options.runner),
            (uvLock: string): Effect.Effect<void> =>
              Effect.zipRight(
                writePinJson(options.pinFilePath, { version }),
                writeTextFile(options.uvLockFilePath, `${uvLock.trim()}\n`)
              )
          )
      )
  );
}

export { evaluateFlakeUvLockSpec, generatedUvLock, updateFlakeUvLock, uvProjectContents };
export type { FlakeUvLockUpdate, UvLockProjectSection, UvLockSpec, UvLockToolSection };
