import { commandOutput, decodeUtf8 } from "coolheaded/repo/layout/command.ts";
import {
  conformanceViolation,
  inputDecodeError,
  internalInvariantError
} from "coolheaded/repo/layout/model.ts";
import type { RepositorySnapshot } from "coolheaded/repo/layout/types.ts";
import nodePath from "node:path";
import { readFile } from "node:fs/promises";

type GitNodeKind = "file" | "executable" | "symlink" | "gitlink";
type GitIndexEntry = Readonly<{ kind: GitNodeKind; mode: string; path: string; stage: number }>;
type RepositoryEnumeration = Readonly<{
  indexPaths: readonly string[];
  visiblePaths: readonly string[];
}>;

const MODES: Readonly<Record<string, GitNodeKind>> = {
  "100644": "file",
  "100755": "executable",
  "120000": "symlink",
  "160000": "gitlink"
};

function validateGitPathNames(paths: readonly string[]): void {
  const folded = new Map<string, string>();
  for (const path of paths) {
    if (path.normalize("NFC") !== path) {
      throw inputDecodeError("Git pathname", `path is not NFC-normalized: ${path}`);
    }
    const key = path.toLocaleLowerCase("en-US");
    const previous = folded.get(key);
    if (previous !== undefined && previous !== path) {
      throw inputDecodeError("Git pathname", `case-fold collision between ${previous} and ${path}`);
    }
    folded.set(key, path);
  }
}

function gitPaths(output: string): readonly string[] {
  const paths = output.split("\0").filter(Boolean).toSorted();
  validateGitPathNames(paths);
  return paths;
}

function parseGitIndexEntry(record: string): GitIndexEntry {
  const separator = record.indexOf("\t");
  const [mode, objectId, stageText] = record.slice(0, separator).split(" ");
  const path = record.slice(separator + 1);
  if (
    separator === -1 ||
    typeof mode !== "string" ||
    mode.length === 0 ||
    typeof objectId !== "string" ||
    objectId.length === 0 ||
    typeof stageText !== "string" ||
    !/^[0-3]$/u.test(stageText)
  ) {
    throw internalInvariantError(`Malformed git ls-files --stage record: ${record}`);
  }
  const kind = MODES[mode];
  if (kind === undefined) {
    throw internalInvariantError(`Unsupported git index mode ${mode} for ${path}`);
  }
  const stage = Number(stageText);
  if (stage !== 0) {
    throw conformanceViolation(`git index contains unresolved stage ${stage} for path ${path}`);
  }
  return { kind, mode, path, stage };
}

async function gitIndexEntriesFrom(root: string): Promise<readonly GitIndexEntry[]> {
  const output = await commandOutput(
    "git",
    ["ls-files", "--full-name", "--stage", "-z", "--cached"],
    root
  );
  const entries = output
    .split("\0")
    .filter(Boolean)
    .map((record) => parseGitIndexEntry(record));
  validateGitPathNames(entries.map(({ path }) => path));
  return entries.toSorted((left, right) => left.path.localeCompare(right.path));
}

async function repositoryRoot(): Promise<string> {
  const output = await commandOutput("git", ["rev-parse", "--show-toplevel"]);
  return output.trim();
}

async function gitPathsFrom(root: string, args: readonly string[]): Promise<readonly string[]> {
  return gitPaths(await commandOutput("git", ["ls-files", "--full-name", "-z", ...args], root));
}

async function stagedLayout(root: string): Promise<string> {
  return await commandOutput("git", ["show", ":layout.cue"], root);
}

async function repositorySnapshot(
  root: string,
  enumeration: RepositoryEnumeration
): Promise<RepositorySnapshot> {
  const [indexTree, layoutBytes] = await Promise.all([
    commandOutput("git", ["write-tree"], root),
    readFile(nodePath.join(root, "layout.cue"))
  ]);
  if (indexTree.trim().length === 0) {
    throw internalInvariantError("git write-tree returned an empty tree ID");
  }
  return {
    enumeration: JSON.stringify(enumeration),
    indexTree: indexTree.trim(),
    layout: decodeUtf8([...layoutBytes], "layout.cue")
  };
}

export {
  gitIndexEntriesFrom,
  gitPaths,
  gitPathsFrom,
  repositoryRoot,
  repositorySnapshot,
  stagedLayout,
  validateGitPathNames
};
export type { GitIndexEntry, RepositoryEnumeration };
