import {
  conformanceViolation,
  isToolExecutionError,
  layout,
  snapshotChangedError
} from "coolheaded/repo/layout/model.ts";
import {
  gitIndexEntriesFrom,
  gitPathsFrom,
  repositoryRoot,
  repositorySnapshot,
  stagedLayout,
  validateGitPathNames
} from "coolheaded/repo/layout/git.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { commandOutput } from "coolheaded/repo/layout/command.ts";
import nodePath from "node:path";
import { tmpdir } from "node:os";

const CUE_FAILURES = [
  "conflicting values",
  "field is required but not present",
  "field not allowed",
  "incomplete value",
  "invalid value",
  "cannot unify"
] as const;

type GitIndexEntry = Awaited<ReturnType<typeof gitIndexEntriesFrom>>[number];
type RepositoryEnumeration = Parameters<typeof repositorySnapshot>[1];

function hasCueFailure(stderr: string): boolean {
  return CUE_FAILURES.some((marker) => stderr.includes(marker));
}

function cueRejected(error: unknown): boolean {
  if (!isToolExecutionError(error) || error.command !== "cue" || error.exitCode !== 1) {
    return false;
  }
  return error.stderr.includes("layout.json") && hasCueFailure(error.stderr);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function validatePaths(
  root: string,
  schema: string,
  label: string,
  paths: readonly string[]
): Promise<void> {
  const temporary = await mkdtemp(nodePath.join(tmpdir(), "coolheaded-layout-"));
  try {
    const schemaPath = nodePath.join(temporary, "layout.cue");
    const candidatePath = nodePath.join(temporary, "layout.json");
    const candidate = `${JSON.stringify(layout(paths), null, 2)}\n`;
    await Promise.all([writeFile(schemaPath, schema), writeFile(candidatePath, candidate)]);
    try {
      await commandOutput("cue", ["vet", schemaPath, candidatePath, "-d", "#Layout"], root);
    } catch (error: unknown) {
      if (cueRejected(error)) {
        throw conformanceViolation(
          `${label} does not conform to layout.cue: ${errorMessage(error)}`
        );
      }
      throw error;
    }
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

async function enumerate(
  root: string
): Promise<Readonly<{ entries: readonly GitIndexEntry[]; state: RepositoryEnumeration }>> {
  const entries = await gitIndexEntriesFrom(root);
  const indexPaths = entries.map(({ path }) => path);
  const visiblePaths = await gitPathsFrom(root, ["--cached", "--others", "--exclude-standard"]);
  validateGitPathNames([...indexPaths, ...visiblePaths]);
  return { entries, state: { indexPaths, visiblePaths } };
}

function validateIndexTypes(entries: readonly GitIndexEntry[]): void {
  const invalid = entries.filter(({ kind }) => kind === "symlink" || kind === "gitlink");
  if (invalid.length > 0) {
    throw conformanceViolation(
      [
        "git index contains nodes that are not regular files:",
        ...invalid.map(({ path, mode, kind }) => `- ${path} (mode ${mode}, kind ${kind})`)
      ].join("\n")
    );
  }
}

async function checkLayout(root: string): Promise<void> {
  const first = await enumerate(root);
  const before = await repositorySnapshot(root, first.state);
  validateIndexTypes(first.entries);
  await validatePaths(root, await stagedLayout(root), "git index", first.state.indexPaths);
  await validatePaths(root, before.layout, "git visible files", first.state.visiblePaths);

  const second = await enumerate(root);
  const after = await repositorySnapshot(root, second.state);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw snapshotChangedError(before, after);
  }
}

async function checkedLayout(): Promise<void> {
  await checkLayout(await repositoryRoot());
}

export { checkedLayout, checkLayout };
