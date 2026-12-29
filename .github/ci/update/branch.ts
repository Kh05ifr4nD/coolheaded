#!/usr/bin/env bun
import { run, writeOutput } from "coolheadedCi/process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";

const DEFAULT_BASE_REF = "main";

interface PreparedBranch {
  readonly expectedRemoteTip: string | null;
}

async function fetchRemoteTip(branch: string, runner: CommandRunner): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const remote = await run(runner, ["git", "ls-remote", "--exit-code", "--heads", "origin", ref], {
    check: false
  });
  if (remote.code === 2) {
    return null;
  }
  if (remote.code !== 0) {
    throw new Error(`Unable to inspect remote update branch ${branch}: ${remote.stderr}`);
  }
  await run(runner, ["git", "fetch", "origin", ref], { capture: false });
  const tip = await run(runner, ["git", "rev-parse", "FETCH_HEAD"]);
  return tip.stdout;
}

async function prepareBranch(
  branch: string,
  runner: CommandRunner,
  baseRef = DEFAULT_BASE_REF
): Promise<PreparedBranch> {
  await run(runner, ["git", "fetch", "origin", baseRef], { capture: false });
  const expectedRemoteTip = await fetchRemoteTip(branch, runner);
  if (expectedRemoteTip !== null) {
    await run(runner, ["git", "checkout", "-B", branch, expectedRemoteTip], {
      capture: false
    });
    const rebase = await run(runner, ["git", "rebase", `origin/${baseRef}`], {
      capture: false,
      check: false
    });
    if (rebase.code !== 0) {
      const conflicts = await run(runner, ["git", "ls-files", "--unmerged"], { check: false });
      await run(runner, ["git", "rebase", "--abort"], {
        capture: false,
        check: false
      });
      const reason =
        conflicts.code === 0 && conflicts.stdout.length > 0 ? "Rebase conflict" : "Rebase failed";
      throw new Error(`${reason} on ${branch} onto origin/${baseRef}: ${rebase.stderr}`);
    }
    return { expectedRemoteTip };
  }

  await run(runner, ["git", "checkout", "-B", branch, `origin/${baseRef}`], {
    capture: false
  });
  return { expectedRemoteTip };
}

async function main(args: readonly string[]): Promise<void> {
  const [branch, baseRef = DEFAULT_BASE_REF] = args;
  if (branch === undefined || branch.length === 0) {
    throw new Error("Usage: branch.ts <branch>");
  }

  const { expectedRemoteTip } = await prepareBranch(branch, bunCommandRunner, baseRef);
  await writeOutput("expectedRemoteTip", expectedRemoteTip ?? "");
}

if (import.meta.main) {
  void main(Bun.argv.slice(2));
}

export { fetchRemoteTip, prepareBranch };
export type { PreparedBranch };
