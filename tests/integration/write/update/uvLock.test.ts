import type { CommandRequest, CommandRunner } from "coolheaded/core/commandRunner.ts";
import type { HttpRequest, HttpResponse } from "coolheaded/core/httpClient.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals
} from "coolheadedTestSupport/assert.ts";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { Effect } from "effect";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { UpdateError } from "coolheaded/core/updateScript.ts";
import { httpJsonError } from "coolheaded/core/fetchHttpClient.ts";
import path from "node:path";
import { test } from "bun:test";
import { tmpdir } from "node:os";
import { updateFlakeUvLock } from "coolheaded/update/uvLock.ts";

const PACKAGE_NAME = "exampleTool";
const VERSION = "1.2.3";
const COMMAND_FAILURE = 23;
const COMMAND_OK = { code: 0, stderr: "", stdout: "" };
const HTTP_OK = 200;
const REQUEST_TIMEOUT_MS = 30_000;
const SECOND_NON_TEXT_BYTE = 254;
const UV_LOCK = "version = 1\n";
const LOCK_SENTINEL = new Uint8Array([2, SECOND_NON_TEXT_BYTE, 3]);
const ENVIRONMENTS = SYSTEM_TARGETS.map(({ pythonEnvironmentMarker }) => pythonEnvironmentMarker);
const ENVIRONMENTS_TOML = ENVIRONMENTS.map((marker) => JSON.stringify(marker)).join(", ");
const SPEC_JSON = JSON.stringify({
  project: {
    dependencies: [`tool==${VERSION}`],
    name: "coolheaded-lock-input",
    "optional-dependencies": { dev: ["pytest"], docs: ["mkdocs"] },
    "requires-python": ">=3.14,<3.15",
    version: "0"
  },
  tool: {
    uv: {
      "constraint-dependencies": ["dep>=1.0.0; sys_platform == 'linux'"],
      environments: ENVIRONMENTS,
      "extra-build-dependencies": { tool: ["setuptools"] }
    }
  }
});
const MINIMAL_SPEC_JSON = JSON.stringify({
  project: {
    dependencies: [`tool==${VERSION}`],
    name: "coolheaded-lock-input",
    "requires-python": ">=3.14,<3.15",
    version: "0"
  },
  tool: {
    uv: {
      environments: ENVIRONMENTS
    }
  }
});
const PYPROJECT = `[project]
name = "coolheaded-lock-input"
version = "0"
requires-python = ">=3.14,<3.15"
dependencies = ["tool==1.2.3"]

[project.optional-dependencies]
dev = ["pytest"]
docs = ["mkdocs"]

[tool.uv]
environments = [${ENVIRONMENTS_TOML}]
constraint-dependencies = ["dep>=1.0.0; sys_platform == 'linux'"]

[tool.uv.extra-build-dependencies]
tool = ["setuptools"]
`;
const MINIMAL_PYPROJECT = `[project]
name = "coolheaded-lock-input"
version = "0"
requires-python = ">=3.14,<3.15"
dependencies = ["tool==1.2.3"]

[tool.uv]
environments = [${ENVIRONMENTS_TOML}]
`;

function options(
  directory: string,
  runner: Readonly<CommandRunner>,
  latestVersion: () => Effect.Effect<string, Error> = (): Effect.Effect<string, Error> =>
    Effect.succeed(VERSION)
): Parameters<typeof updateFlakeUvLock>[0] {
  return {
    args: [],
    latestVersion,
    packageName: PACKAGE_NAME,
    pinFilePath: `${directory}/pin.json`,
    repositoryRootPath: directory,
    runner,
    uvLockFilePath: `${directory}/uv.lock`
  };
}

function evalSpecRequest(directory: string): CommandRequest {
  return {
    command: [
      "nix",
      "eval",
      "--json",
      `.#${PACKAGE_NAME}.uvLockSpec`,
      "--apply",
      `spec: spec "${VERSION}"`
    ],
    cwd: directory
  };
}

function assertUvLockRequest(directory: string): (request: Readonly<CommandRequest>) => void {
  return (request: Readonly<CommandRequest>): void => {
    const workspacePath = request.command.at(8);
    if (workspacePath === undefined) {
      throw new TypeError("uv request requires workspace");
    }
    assertEquals(request, {
      command: [
        "nix",
        "run",
        "--inputs-from",
        directory,
        "nixpkgs#uv",
        "--",
        "lock",
        "--project",
        workspacePath,
        "--no-progress"
      ],
      cwd: directory
    });
  };
}

function assertCatLockRequest(request: Readonly<CommandRequest>): void {
  const [, uvLockFilePath] = request.command;
  if (uvLockFilePath === undefined) {
    throw new TypeError("cat request requires lock path");
  }
  assertEquals(request, { command: ["cat", uvLockFilePath] });
  assertEquals(uvLockFilePath.endsWith("/uv.lock"), true);
}

function prepareUvLockWith(
  expectedPyproject: string
): (request: Readonly<CommandRequest>) => Promise<void> {
  return async (request: Readonly<CommandRequest>): Promise<void> => {
    const workspacePath = request.command.at(8);
    if (workspacePath === undefined) {
      throw new TypeError("uv request requires workspace");
    }
    assertEquals(await readFile(`${workspacePath}/pyproject.toml`, "utf8"), expectedPyproject);
    await writeFile(`${workspacePath}/uv.lock`, UV_LOCK);
  };
}

async function assertMalformedSpecRejected(malformed: string): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  await writeFile(`${directory}/pin.json`, '{ "version": "1.0.0" }\n');
  await writeFile(`${directory}/uv.lock`, LOCK_SENTINEL);
  const runner = new FakeCommandRunner([
    {
      request: evalSpecRequest(directory),
      result: { ...COMMAND_OK, stdout: malformed }
    }
  ]);
  try {
    const updateEffect = updateFlakeUvLock(options(directory, runner));
    const failureEffect = Effect.flip(updateEffect);
    const error = await Effect.runPromise(failureEffect);
    assertInstanceOf(error, UpdateError);
    assertEquals(new Uint8Array(await readFile(`${directory}/uv.lock`)), LOCK_SENTINEL);
    runner.assertExhausted();
  } finally {
    await rm(directory, { recursive: true });
  }
}

test("Flake UV lock update writes exact generated project, lock, and pin", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  await writeFile(`${directory}/pin.json`, '{ "version": "1.0.0" }\n');
  const runner = new FakeCommandRunner([
    {
      request: evalSpecRequest(directory),
      result: { ...COMMAND_OK, stdout: `${SPEC_JSON}\n` }
    },
    {
      assertRequest: assertUvLockRequest(directory),
      effect: prepareUvLockWith(PYPROJECT),
      result: COMMAND_OK
    },
    {
      assertRequest: assertCatLockRequest,
      result: { ...COMMAND_OK, stdout: UV_LOCK }
    }
  ]);
  try {
    await Effect.runPromise(updateFlakeUvLock(options(directory, runner)));
    assertEquals(
      await readFile(`${directory}/pin.json`, "utf8"),
      `{\n  "version": "${VERSION}"\n}\n`
    );
    assertEquals(await readFile(`${directory}/uv.lock`, "utf8"), UV_LOCK);
    const uvRequest = runner.calls().at(1);
    const catRequest = runner.calls().at(2);
    const workspacePath = uvRequest?.command.at(8);
    assertEquals(catRequest?.command[1], `${workspacePath}/uv.lock`);
    runner.assertExhausted();
    await assertRejects(() => stat(workspacePath ?? ""));
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("Flake UV lock update omits absent optional sections", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  await writeFile(`${directory}/pin.json`, '{ "version": "1.0.0" }\n');
  const runner = new FakeCommandRunner([
    {
      request: evalSpecRequest(directory),
      result: { ...COMMAND_OK, stdout: `${MINIMAL_SPEC_JSON}\n` }
    },
    {
      assertRequest: assertUvLockRequest(directory),
      effect: prepareUvLockWith(MINIMAL_PYPROJECT),
      result: COMMAND_OK
    },
    {
      assertRequest: assertCatLockRequest,
      result: { ...COMMAND_OK, stdout: UV_LOCK }
    }
  ]);
  try {
    await Effect.runPromise(updateFlakeUvLock(options(directory, runner)));
    assertEquals(await readFile(`${directory}/uv.lock`, "utf8"), UV_LOCK);
    runner.assertExhausted();
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("Flake UV lock update preserves targets after spec evaluation failure", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  await writeFile(`${directory}/pin.json`, '{ "version": "1.0.0" }\n');
  await writeFile(`${directory}/uv.lock`, LOCK_SENTINEL);
  const failureResult = { code: COMMAND_FAILURE, stderr: "spec eval failed", stdout: "" };
  const runner = new FakeCommandRunner([
    {
      request: evalSpecRequest(directory),
      result: failureResult
    }
  ]);
  try {
    const update = updateFlakeUvLock(options(directory, runner));
    const error = await Effect.runPromise(Effect.flip(update));
    assertInstanceOf(error, UpdateError);
    assertEquals(error.message, "Failed to run nix: exit 23: spec eval failed");
    assertEquals(await readFile(`${directory}/pin.json`, "utf8"), '{ "version": "1.0.0" }\n');
    assertEquals(new Uint8Array(await readFile(`${directory}/uv.lock`)), LOCK_SENTINEL);
    assertStrictEquals(runner.observations()[0]?.result, failureResult);
    runner.assertExhausted();
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("Flake UV lock update rejects malformed spec payloads", async (): Promise<void> => {
  const cases = [
    "not-json",
    "{}",
    JSON.stringify({ project: {}, tool: { uv: {} } }),
    JSON.stringify({
      project: { dependencies: [], name: "x", "requires-python": ">=3.14,<3.15", version: "0" },
      tool: { uv: {} }
    }),
    JSON.stringify({
      project: { dependencies: [], name: "x", "requires-python": ">=3.14,<3.15", version: "0" },
      tool: { uv: "bad" }
    })
  ];
  await Promise.all(
    cases.map((malformed: string): Promise<void> => assertMalformedSpecRejected(malformed))
  );
});

test("Flake UV lock update preserves latest JSON error identity and targets", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const pinSentinel = new globalThis.TextEncoder().encode('{ "version": "1.0.0" }\n');
  await writeFile(`${directory}/pin.json`, pinSentinel);
  await writeFile(`${directory}/uv.lock`, LOCK_SENTINEL);
  const request: HttpRequest = {
    headers: {},
    method: "GET",
    timeoutMs: REQUEST_TIMEOUT_MS,
    url: "https://example.test/latest"
  };
  const response: HttpResponse = {
    body: new Uint8Array(),
    headers: {},
    status: HTTP_OK,
    statusText: "OK",
    url: request.url
  };
  const error = httpJsonError(request, response, new Error("latest JSON sentinel"));
  const runner = new FakeCommandRunner([]);
  try {
    const updateEffect = updateFlakeUvLock(
      options(directory, runner, (): Effect.Effect<string, Error> => Effect.fail(error))
    );
    const failureEffect = Effect.flip(updateEffect);
    const failure = await Effect.runPromise(failureEffect);
    assertStrictEquals(failure, error);
    assertEquals(new Uint8Array(await readFile(`${directory}/pin.json`)), pinSentinel);
    assertEquals(new Uint8Array(await readFile(`${directory}/uv.lock`)), LOCK_SENTINEL);
    runner.assertExhausted();
  } finally {
    await rm(directory, { recursive: true });
  }
});
