import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import { tmpdir } from "node:os";

const EXECUTABLE_MODE = 0o755;
const PROBE_ERROR_EXIT_CODE = 19;
const REPOSITORY_ROOT_PATH = new globalThis.URL("../../../../", import.meta.url).pathname;
type FixtureFile = Readonly<{
  readonly contents: string;
  readonly path: string;
}>;

type RepositoryFixture = Readonly<{
  readonly files?: readonly FixtureFile[];
  readonly gitignore?: string;
  readonly pathFields?: string;
  readonly requiredFields?: string;
}>;

type LayoutCheckerOutput = Readonly<{
  readonly stderr: string;
  readonly success: boolean;
}>;

type LayoutProbeResult = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredToolPath(environmentVariable: string): string {
  const value = Bun.env[environmentVariable];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${environmentVariable} is not set; run tests in nix develop`);
  }

  return value;
}

type ProcessRequest = Readonly<{
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: readonly number[];
}>;

async function runProcess(
  executable: string,
  request: Readonly<ProcessRequest>
): Promise<
  Readonly<{
    readonly code: number;
    readonly success: boolean;
    readonly stdout: Readonly<Uint8Array>;
    readonly stderr: Readonly<Uint8Array>;
  }>
> {
  const child = Bun.spawn([executable, ...request.args], {
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    ...(request.env === undefined ? {} : { env: request.env }),
    stderr: "pipe",
    stdin: request.input === undefined ? "ignore" : new Uint8Array(request.input),
    stdout: "pipe"
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new globalThis.Response(child.stdout).bytes(),
    new globalThis.Response(child.stderr).bytes()
  ]);
  return { code, stderr, stdout, success: code === 0 };
}

async function temporaryFile(prefix: string): Promise<string> {
  const directory = await mkdtemp(nodePath.join(tmpdir(), prefix));
  const path = nodePath.join(directory, "probe.ts");
  await writeFile(path, "");
  return path;
}

async function runGit(
  repositoryRoot: string,
  args: readonly string[],
  input?: string
): Promise<string> {
  const output = await runProcess(requiredToolPath("COOLHEADED_GIT"), {
    args,
    cwd: repositoryRoot,
    env: { PATH: Bun.env["PATH"] ?? "" },
    ...(input === undefined ? {} : { input: [...new globalThis.TextEncoder().encode(input)] })
  });
  const stderr = new globalThis.TextDecoder().decode(output.stderr).trim();
  if (!output.success) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }

  return new globalThis.TextDecoder().decode(output.stdout);
}

async function runGitBytes(
  repositoryRoot: string,
  args: readonly string[],
  input: readonly number[]
): Promise<void> {
  const output = await runProcess(requiredToolPath("COOLHEADED_GIT"), {
    args,
    cwd: repositoryRoot,
    env: { PATH: Bun.env["PATH"] ?? "" },
    input
  });
  if (!output.success) {
    throw new Error(new globalThis.TextDecoder().decode(output.stderr).trim());
  }
}

async function writeRepositoryFixture(
  repositoryRoot: string,
  fixture: RepositoryFixture = {}
): Promise<void> {
  const pathFields = fixture.pathFields ?? "";
  const requiredFields = fixture.requiredFields ?? "";
  await runGit(repositoryRoot, ["init"]);
  await writeFile(nodePath.join(repositoryRoot, ".gitignore"), fixture.gitignore ?? "");
  await writeFile(
    nodePath.join(repositoryRoot, "layout.cue"),
    `package layout

#RegularFile: true

#LayoutPath: {
	".gitignore"?:   #RegularFile
	"layout.cue"?: #RegularFile
${pathFields}
}

#Layout: {
	".gitignore"!:   #RegularFile
	"layout.cue"!: #RegularFile
${requiredFields}
}
`
  );
  await Promise.all(
    (fixture.files ?? []).map(async (file: FixtureFile): Promise<void> => {
      const path = nodePath.join(repositoryRoot, file.path);
      const parent = nodePath.join(path, "..");
      await mkdir(parent, { recursive: true });
      await writeFile(path, file.contents);
    })
  );
  await runGit(repositoryRoot, ["add", ".gitignore", "layout.cue"]);
}

async function runLayoutChecker(
  repositoryRoot: string,
  cuePath: string
): Promise<LayoutCheckerOutput> {
  const gitPath = requiredToolPath("COOLHEADED_GIT");
  const temporaryRoot = nodePath.dirname(repositoryRoot);
  const output = await runProcess(requiredToolPath("COOLHEADED_BUN"), {
    args: ["run", nodePath.join(REPOSITORY_ROOT_PATH, "lib/ts/repo/layout.ts")],
    cwd: repositoryRoot,
    env: {
      COOLHEADED_BUN: requiredToolPath("COOLHEADED_BUN"),
      COOLHEADED_CUE: cuePath,
      COOLHEADED_GIT: gitPath,
      PATH: Bun.env["PATH"] ?? "",
      TMPDIR: temporaryRoot
    }
  });

  return {
    stderr: new globalThis.TextDecoder().decode(output.stderr),
    success: output.success
  };
}

async function runLayoutErrorProbe(
  repositoryRoot: string,
  cuePath: string
): Promise<LayoutProbeResult> {
  const probePath = await temporaryFile("coolheaded-layout-probe-");
  try {
    const gitPath = requiredToolPath("COOLHEADED_GIT");
    const temporaryRoot = nodePath.dirname(probePath);
    const checkModule = new globalThis.URL(
      "lib/ts/repo/layout/check.ts",
      new globalThis.URL(`file://${REPOSITORY_ROOT_PATH}/`)
    ).href;
    await writeFile(
      probePath,
      `import { checkLayout } from ${JSON.stringify(checkModule)};
try {
  await checkLayout(Bun.argv.slice(2)[0] ?? "");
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
      args: ["run", probePath, repositoryRoot],
      cwd: repositoryRoot,
      env: {
        COOLHEADED_CUE: cuePath,
        COOLHEADED_GIT: gitPath,
        PATH: Bun.env["PATH"] ?? "",
        TMPDIR: temporaryRoot
      }
    });
    if (output.code !== PROBE_ERROR_EXIT_CODE) {
      throw new Error(new globalThis.TextDecoder().decode(output.stderr).trim());
    }
    const value: unknown = JSON.parse(new globalThis.TextDecoder().decode(output.stdout));
    if (!isRecord(value)) {
      throw new Error("layout probe did not emit a structured error");
    }
    return value;
  } finally {
    await rm(nodePath.dirname(probePath), { recursive: true });
  }
}

async function withTemporaryDirectory<Success>(
  useDirectory: (directoryPath: string) => Promise<Success>
): Promise<Success> {
  const directoryPath = await mkdtemp(nodePath.join(tmpdir(), "coolheaded-layout-test-"));
  try {
    return await useDirectory(directoryPath);
  } finally {
    await rm(directoryPath, { recursive: true });
  }
}

export {
  runProcess,
  temporaryFile,
  EXECUTABLE_MODE,
  REPOSITORY_ROOT_PATH,
  requiredToolPath,
  runLayoutErrorProbe,
  runLayoutChecker,
  runGit,
  runGitBytes,
  withTemporaryDirectory,
  writeRepositoryFixture
};
export type { RepositoryFixture };
