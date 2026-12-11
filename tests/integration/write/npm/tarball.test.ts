import type { CommandRequest, CommandResult } from "coolheaded/core/commandRunner.ts";
import type { HttpRequest, JsonResponse } from "coolheaded/core/httpClient.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals
} from "coolheadedTestSupport/assert.ts";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { Effect } from "effect";
import { FakeCommandRunner } from "coolheadedTestSupport/commandRunner.ts";
import { UpdateError } from "coolheaded/core/updateScript.ts";
import { httpJsonError } from "coolheaded/core/fetchHttpClient.ts";
import path from "node:path";
import { strictJsonClient } from "coolheadedTestSupport/httpClient.ts";
import { test } from "bun:test";
import { tmpdir } from "node:os";
import { updateNpmTarballPackage } from "coolheaded/npm/tarball.ts";

const VERSION = "1.2.3";
const PACKAGE_NAME = "@scope/example";
const COMMAND_OK: CommandResult = { code: 0, stderr: "", stdout: "" };
const COMMAND_FAILURE = 23;
const HTTP_OK = 200;
const NON_TEXT_BYTE = 255;
const REQUEST_TIMEOUT_MS = 30_000;
const SECOND_NON_TEXT_BYTE = 254;
const PREFETCH_OUT = "/nix/store/prefetch-npm-deps";
const VENDOR_HASH = "sha256-VENDOR";
const INTEGRITY =
  "sha512-BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBA==";
const PACKAGE_LOCK = '{"lockfileVersion":3}\n';
const PIN_SENTINEL = new Uint8Array([0, NON_TEXT_BYTE, 1]);
const LOCK_SENTINEL = new Uint8Array([2, SECOND_NON_TEXT_BYTE, 3]);
const REGISTRY_URL = "https://registry.npmjs.org/%40scope%2Fexample";
const REGISTRY_REQUEST: HttpRequest = {
  headers: {},
  method: "GET",
  timeoutMs: REQUEST_TIMEOUT_MS,
  url: REGISTRY_URL
};

function response(): JsonResponse {
  return {
    response: {
      body: new Uint8Array(),
      headers: {},
      status: HTTP_OK,
      statusText: "OK",
      url: REGISTRY_URL
    },
    value: { versions: { [VERSION]: { dist: { integrity: INTEGRITY } } } }
  };
}

function workspaceEffect(
  packageJson: string,
  packageLock?: string,
  expectedPackageJson = `{\n  "name": "example"\n}\n`
): (request: CommandRequest) => Promise<void> {
  return async (request: CommandRequest): Promise<void> => {
    const workspacePath = request.cwd;
    if (workspacePath === undefined) {
      throw new TypeError("workspace request requires cwd");
    }
    if (request.command[0] === "tar") {
      await writeFile(`${workspacePath}/package.json`, packageJson);
    } else if (packageLock !== undefined) {
      assertEquals(await readFile(`${workspacePath}/package.json`, "utf8"), expectedPackageJson);
      await writeFile(`${workspacePath}/package-lock.json`, packageLock);
    }
  };
}

function requests(
  repositoryRootPath: string,
  packageJson: string,
  packageLock?: string,
  expectedPackageJson?: string
): readonly ConstructorParameters<typeof FakeCommandRunner>[0][number][] {
  return [
    {
      request: {
        command: [
          "nix",
          "build",
          "--no-link",
          "--print-out-paths",
          "--inputs-from",
          repositoryRootPath,
          "nixpkgs#prefetch-npm-deps"
        ]
      },
      result: { ...COMMAND_OK, stdout: PREFETCH_OUT }
    },
    {
      assertRequest(request): void {
        const archivePath = request.command.at(-1);
        if (archivePath === undefined) {
          throw new TypeError("curl request requires archive path");
        }
        assertEquals(request, {
          command: [
            "curl",
            "-fsSL",
            `https://registry.npmjs.org/${PACKAGE_NAME}/-/example-${VERSION}.tgz`,
            "-o",
            archivePath
          ]
        });
        assertEquals(archivePath.endsWith("/package.tgz"), true);
      },
      result: COMMAND_OK
    },
    {
      assertRequest(request): void {
        const workspacePath = request.cwd;
        if (workspacePath === undefined) {
          throw new TypeError("tar request requires cwd");
        }
        assertEquals(request, {
          command: ["tar", "-xzf", `${workspacePath}/package.tgz`, "--strip-components=1"],
          cwd: workspacePath
        });
      },
      effect: workspaceEffect(packageJson),
      result: COMMAND_OK
    },
    ...(packageLock === undefined
      ? []
      : [
          {
            assertRequest(request: CommandRequest): void {
              const workspacePath = request.cwd;
              if (workspacePath === undefined) {
                throw new TypeError("npm request requires cwd");
              }
              assertEquals(request, {
                command: [
                  "nix",
                  "shell",
                  "--inputs-from",
                  repositoryRootPath,
                  "nixpkgs#nodejs",
                  "-c",
                  "npm",
                  "install",
                  "--package-lock-only",
                  "--ignore-scripts",
                  "--omit=dev",
                  "--no-audit",
                  "--no-fund",
                  "--silent"
                ],
                cwd: workspacePath
              });
            },
            effect: workspaceEffect(packageJson, packageLock, expectedPackageJson),
            result: COMMAND_OK
          },
          {
            assertRequest(request: CommandRequest): void {
              const [, packageLockPath] = request.command;
              if (packageLockPath === undefined) {
                throw new TypeError("prefetch request requires package lock");
              }
              assertEquals(request, {
                command: [`${PREFETCH_OUT}/bin/prefetch-npm-deps`, packageLockPath]
              });
              assertEquals(packageLockPath.endsWith("/package-lock.json"), true);
            },
            result: { ...COMMAND_OK, stdout: VENDOR_HASH }
          }
        ])
  ];
}

test("npm tarball update writes sanitized lock and exact pin", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const packageDirectory = `${directory}/packages/example`;
  const repositoryRootPath = `${directory}/`;
  const packageJson =
    '{"name":"example","os":["darwin"],"scripts":{"build":"false"},"devDependencies":{"x":"1"}}';
  await mkdir(packageDirectory, { recursive: true });
  const runner = new FakeCommandRunner(
    requests(repositoryRootPath, packageJson, PACKAGE_LOCK, '{\n  "name": "example"\n}\n')
  );
  const json = strictJsonClient([
    {
      effect: (): Effect.Effect<ReturnType<typeof response>> => Effect.succeed(response()),
      request: REGISTRY_REQUEST
    }
  ]);
  try {
    await Effect.runPromise(
      updateNpmTarballPackage({
        args: [VERSION],
        importMetaUrl: `file://${packageDirectory}/update.ts`,
        jsonClient: json.client,
        packageName: PACKAGE_NAME,
        runner,
        systems: ["aarch64-darwin"],
        tarballBaseName: "example"
      })
    );
    assertEquals(await readFile(`${packageDirectory}/package-lock.json`, "utf8"), PACKAGE_LOCK);
    assertEquals(
      await readFile(`${packageDirectory}/pin.json`, "utf8"),
      `{\n  "version": "${VERSION}",\n  "platformPackageHashes": {\n    "aarch64-darwin": "${INTEGRITY}"\n  },\n  "npmVendorHash": "${VENDOR_HASH}"\n}\n`
    );
    const workspacePath = runner.calls()[2]?.cwd;
    assertEquals(runner.calls()[3]?.cwd, workspacePath);
    assertEquals(runner.calls()[4]?.command[1], `${workspacePath}/package-lock.json`);
    runner.assertExhausted();
    json.assertExhausted();
    await assertRejects(() => stat(workspacePath ?? ""));
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("npm tarball update preserves targets when npm lock prefetch fails", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const packageDirectory = `${directory}/packages/example`;
  const repositoryRootPath = `${directory}/`;
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(`${packageDirectory}/pin.json`, PIN_SENTINEL);
  await writeFile(`${packageDirectory}/package-lock.json`, LOCK_SENTINEL);
  const failureResult = { code: COMMAND_FAILURE, stderr: "prefetch failed", stdout: "" };
  const json = strictJsonClient([
    {
      effect: (): Effect.Effect<ReturnType<typeof response>> => Effect.succeed(response()),
      request: REGISTRY_REQUEST
    }
  ]);
  const runner = new FakeCommandRunner([
    {
      request: {
        command: [
          "nix",
          "build",
          "--no-link",
          "--print-out-paths",
          "--inputs-from",
          repositoryRootPath,
          "nixpkgs#prefetch-npm-deps"
        ]
      },
      result: failureResult
    }
  ]);
  try {
    const error = await Effect.runPromise(
      Effect.flip(
        updateNpmTarballPackage({
          args: [VERSION],
          importMetaUrl: `file://${packageDirectory}/update.ts`,
          jsonClient: json.client,
          packageName: PACKAGE_NAME,
          runner,
          systems: ["aarch64-darwin"],
          tarballBaseName: "example"
        })
      )
    );
    assertInstanceOf(error, UpdateError);
    assertEquals(error.message, "Failed to run nix: exit 23: prefetch failed");
    assertEquals(new Uint8Array(await readFile(`${packageDirectory}/pin.json`)), PIN_SENTINEL);
    assertEquals(
      new Uint8Array(await readFile(`${packageDirectory}/package-lock.json`)),
      LOCK_SENTINEL
    );
    assertStrictEquals(runner.observations()[0]?.result, failureResult);
    runner.assertExhausted();
    json.assertExhausted();
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("npm tarball update removes selected runtime dependencies", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const packageDirectory = `${directory}/packages/example`;
  const repositoryRootPath = `${directory}/`;
  const packageJson =
    '{"name":"example","dependencies":{"remove-me":"1","keep-me":"1"},"optionalDependencies":{"remove-me-too":"1","keep-me-too":"1"}}';
  const expectedPackageJson = `{
  "name": "example",
  "dependencies": {
    "keep-me": "1"
  },
  "optionalDependencies": {
    "keep-me-too": "1"
  }
}
`;
  await mkdir(packageDirectory, { recursive: true });
  const runner = new FakeCommandRunner(
    requests(repositoryRootPath, packageJson, PACKAGE_LOCK, expectedPackageJson)
  );
  const json = strictJsonClient([
    {
      effect: (): Effect.Effect<ReturnType<typeof response>> => Effect.succeed(response()),
      request: REGISTRY_REQUEST
    }
  ]);
  try {
    await Effect.runPromise(
      updateNpmTarballPackage({
        args: [VERSION],
        importMetaUrl: `file://${packageDirectory}/update.ts`,
        jsonClient: json.client,
        packageName: PACKAGE_NAME,
        removeDependencies: ["remove-me", "remove-me-too"],
        runner,
        systems: ["aarch64-darwin"],
        tarballBaseName: "example"
      })
    );
    runner.assertExhausted();
    json.assertExhausted();
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("npm tarball update preserves targets after invalid package JSON", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const packageDirectory = `${directory}/packages/example`;
  const repositoryRootPath = `${directory}/`;
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(`${packageDirectory}/pin.json`, PIN_SENTINEL);
  await writeFile(`${packageDirectory}/package-lock.json`, LOCK_SENTINEL);
  const runner = new FakeCommandRunner(requests(repositoryRootPath, "{"));
  const json = strictJsonClient([
    {
      effect: (): Effect.Effect<JsonResponse> => Effect.succeed(response()),
      request: REGISTRY_REQUEST
    }
  ]);
  try {
    const error = await Effect.runPromise(
      Effect.flip(
        updateNpmTarballPackage({
          args: [VERSION],
          importMetaUrl: `file://${packageDirectory}/update.ts`,
          jsonClient: json.client,
          packageName: PACKAGE_NAME,
          runner,
          systems: ["aarch64-darwin"],
          tarballBaseName: "example"
        })
      )
    );
    assertInstanceOf(error, SyntaxError);
    assertEquals(new Uint8Array(await readFile(`${packageDirectory}/pin.json`)), PIN_SENTINEL);
    assertEquals(
      new Uint8Array(await readFile(`${packageDirectory}/package-lock.json`)),
      LOCK_SENTINEL
    );
    const workspacePath = runner.calls()[2]?.cwd;
    runner.assertExhausted();
    json.assertExhausted();
    await assertRejects(() => stat(workspacePath ?? ""));
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("npm tarball update preserves targets and JSON error identity", async (): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  const packageDirectory = `${directory}/packages/example`;
  const pinContents = new globalThis.TextEncoder().encode('{\n  "version": "1.0.0"\n}\n');
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(`${packageDirectory}/pin.json`, pinContents);
  await writeFile(`${packageDirectory}/package-lock.json`, LOCK_SENTINEL);
  const runner = new FakeCommandRunner([]);
  const responseValue = response().response;
  const error = httpJsonError(REGISTRY_REQUEST, responseValue, new Error("invalid JSON sentinel"));
  const json = strictJsonClient([
    {
      effect: (): Effect.Effect<never, typeof error> => Effect.fail(error),
      request: REGISTRY_REQUEST
    }
  ]);
  try {
    const failure = await Effect.runPromise(
      Effect.flip(
        updateNpmTarballPackage({
          args: [],
          importMetaUrl: `file://${packageDirectory}/update.ts`,
          jsonClient: json.client,
          packageName: PACKAGE_NAME,
          runner,
          systems: ["aarch64-darwin"],
          tarballBaseName: "example"
        })
      )
    );
    assertStrictEquals(failure, error);
    assertEquals(new Uint8Array(await readFile(`${packageDirectory}/pin.json`)), pinContents);
    assertEquals(
      new Uint8Array(await readFile(`${packageDirectory}/package-lock.json`)),
      LOCK_SENTINEL
    );
    runner.assertExhausted();
    json.assertExhausted();
  } finally {
    await rm(directory, { recursive: true });
  }
});
