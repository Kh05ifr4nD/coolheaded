import { REPOSITORY_ROOT_PATH, requiredToolPath, runProcess, temporaryFile } from "./fixture.ts";
import type { RepositorySnapshot, ToolIdentity } from "coolheaded/repo/layout/types.ts";
import { rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

type ToolEnvironment = Readonly<{
  readonly cue: string;
  readonly git: string;
}>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseToolIdentity(value: unknown): ToolIdentity {
  if (
    !isRecord(value) ||
    typeof value["executable"] !== "string" ||
    typeof value["sha256"] !== "string" ||
    typeof value["version"] !== "string"
  ) {
    throw new Error("invalid tool identity");
  }

  return {
    executable: value["executable"],
    sha256: value["sha256"],
    version: value["version"]
  };
}

function parseRepositorySnapshot(value: unknown): RepositorySnapshot {
  if (
    !isRecord(value) ||
    typeof value["enumerationSha256"] !== "string" ||
    typeof value["layoutSha256"] !== "string" ||
    typeof value["head"] !== "string" ||
    typeof value["indexTree"] !== "string" ||
    !isRecord(value["tools"])
  ) {
    throw new Error("invalid repository snapshot");
  }

  return {
    enumerationSha256: value["enumerationSha256"],
    head: value["head"],
    indexTree: value["indexTree"],
    layoutSha256: value["layoutSha256"],
    tools: {
      bun: parseToolIdentity(value["tools"]["bun"]),
      cue: parseToolIdentity(value["tools"]["cue"]),
      git: parseToolIdentity(value["tools"]["git"])
    }
  };
}

async function runSnapshotProbe(
  repositoryRoot: string,
  tools: ToolEnvironment
): Promise<RepositorySnapshot> {
  const probePath = await temporaryFile("coolheaded-snapshot-probe-");
  try {
    const gitModule = new globalThis.URL(
      "lib/ts/repo/layout/git.ts",
      new globalThis.URL(`file://${REPOSITORY_ROOT_PATH}/`)
    ).href;
    await writeFile(
      probePath,
      `import { repositorySnapshot } from ${JSON.stringify(gitModule)};
const snapshot = await repositorySnapshot(Bun.argv.slice(2)[0] ?? "", {
  indexPaths: [".gitignore", "layout.cue"],
  visiblePaths: [],
});
console.log(JSON.stringify(snapshot));
`
    );
    const output = await runProcess(requiredToolPath("COOLHEADED_BUN"), {
      args: ["run", probePath, repositoryRoot],
      cwd: repositoryRoot,
      env: {
        COOLHEADED_CUE: tools.cue,
        COOLHEADED_GIT: tools.git,
        PATH: Bun.env["PATH"] ?? ""
      }
    });
    if (!output.success) {
      throw new Error(new globalThis.TextDecoder().decode(output.stderr).trim());
    }
    return parseRepositorySnapshot(JSON.parse(new globalThis.TextDecoder().decode(output.stdout)));
  } finally {
    await rm(nodePath.dirname(probePath), { recursive: true });
  }
}

function actualToolEnvironment(): ToolEnvironment {
  return {
    cue: requiredToolPath("COOLHEADED_CUE"),
    git: requiredToolPath("COOLHEADED_GIT")
  };
}

export { actualToolEnvironment, runSnapshotProbe };
export type { ToolEnvironment };
