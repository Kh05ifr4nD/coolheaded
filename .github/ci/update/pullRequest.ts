#!/usr/bin/env bun
import { gitHasChanges, run, writeStdout } from "coolheadedCi/process.ts";
import type { CommandRunner } from "coolheaded/core/commandRunner.ts";
import { bunCommandRunner } from "coolheaded/core/bunCommandRunner.ts";
import { fetchRemoteTip } from "coolheadedCi/update/branch.ts";
import { isRecord } from "coolheaded/core/record.ts";

const BASE_BRANCH = "main";

interface PullRequestConfig {
  readonly autoMerge: boolean;
  readonly body: string;
  readonly branch: string;
  readonly dryRun: boolean;
  readonly expectedRemoteTip: string | null;
  readonly labels: readonly string[];
  readonly preserveExisting: boolean;
  readonly title: string;
}

function valueAfter(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  const value = index === -1 ? undefined : args[index + 1];
  return value;
}

function labelsFrom(value: string | undefined): readonly string[] {
  return (value ?? "dependencies,automated")
    .split(",")
    .map((label: string): string => label.trim())
    .filter((label: string): boolean => label.length > 0);
}

function parseConfig(args: readonly string[]): PullRequestConfig {
  const branch = valueAfter(args, "--branch");
  const title = valueAfter(args, "--title");
  const body = valueAfter(args, "--body") ?? "";
  const expectedRemoteTip = valueAfter(args, "--expected-remote-tip");
  if (branch === undefined || title === undefined || expectedRemoteTip === undefined) {
    throw new Error(
      "Usage: pullRequest.ts --branch <branch> --title <title> --expected-remote-tip <sha-or-empty> [--body <body>]"
    );
  }
  if (expectedRemoteTip.length > 0 && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(expectedRemoteTip)) {
    throw new Error("Expected a remote commit id or an empty value");
  }

  return {
    autoMerge: valueAfter(args, "--auto-merge") !== "false",
    body,
    branch,
    dryRun: args.includes("--dry-run"),
    expectedRemoteTip: expectedRemoteTip.length === 0 ? null : expectedRemoteTip,
    labels: labelsFrom(valueAfter(args, "--labels")),
    preserveExisting: args.includes("--preserve-existing"),
    title
  };
}

async function existingPullRequest(
  branch: string,
  runner: CommandRunner
): Promise<Readonly<{ number: string; autoMerge: boolean }> | undefined> {
  const result = await run(runner, [
    "gh",
    "pr",
    "list",
    "--base",
    BASE_BRANCH,
    "--head",
    branch,
    "--json",
    "number,isCrossRepository,autoMergeRequest"
  ]);
  const requests: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(requests)) {
    throw new TypeError("Expected a list of open pull requests");
  }
  for (const request of requests) {
    if (
      isRecord(request) &&
      request["isCrossRepository"] === false &&
      typeof request["number"] === "number"
    ) {
      return {
        autoMerge: isRecord(request["autoMergeRequest"]),
        number: String(request["number"])
      };
    }
  }
  return undefined;
}

function labelArgs(labels: readonly string[]): readonly string[] {
  return labels.flatMap((label: string): readonly string[] => ["--label", label]);
}

function labelColor(label: string): string {
  switch (label) {
    case "automated": {
      return "ededed";
    }
    case "bunDependencies": {
      return "3178c6";
    }
    case "dependencies": {
      return "0366d6";
    }
    case "flakeInput": {
      return "5319e7";
    }
    case "package": {
      return "0e8a16";
    }
    default: {
      return "ededed";
    }
  }
}

function pullRequestCommand(
  prNumber: string | undefined,
  config: Readonly<PullRequestConfig>
): readonly string[] | null {
  if (prNumber === undefined) {
    return [
      "gh",
      "pr",
      "create",
      "--base",
      BASE_BRANCH,
      "--head",
      config.branch,
      "--title",
      config.title,
      "--body",
      config.body,
      ...labelArgs(config.labels)
    ];
  }
  if (config.preserveExisting) {
    return null;
  }
  return ["gh", "pr", "edit", prNumber, "--title", config.title, "--body", config.body];
}

function repositoryName(): string {
  const repository = Bun.env["GITHUB_REPOSITORY"];
  if (repository === undefined || repository.length === 0) {
    throw new Error("GITHUB_REPOSITORY is required to enable auto-merge");
  }

  return repository;
}

function arrayHasRequiredStatusChecks(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function classicProtectionHasRequiredChecks(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  const { checks, contexts } = value;
  return arrayHasRequiredStatusChecks(contexts) || arrayHasRequiredStatusChecks(checks);
}

function branchRulesHaveRequiredChecks(rules: unknown): boolean {
  return (
    Array.isArray(rules) &&
    rules.some((rule: unknown): boolean => {
      if (!isRecord(rule) || rule["type"] !== "required_status_checks") {
        return false;
      }

      const { parameters } = rule;
      return (
        isRecord(parameters) && arrayHasRequiredStatusChecks(parameters["required_status_checks"])
      );
    })
  );
}

async function classicProtectionReady(
  repository: string,
  branch: string,
  runner: CommandRunner
): Promise<boolean> {
  const result = await run(
    runner,
    ["gh", "api", `repos/${repository}/branches/${branch}/protection/required_status_checks`],
    { capture: true, check: false }
  );
  return result.code === 0 && classicProtectionHasRequiredChecks(JSON.parse(result.stdout));
}

async function rulesetProtectionReady(
  repository: string,
  branch: string,
  runner: CommandRunner
): Promise<boolean> {
  const result = await run(runner, [
    "gh",
    "api",
    "--paginate",
    "--slurp",
    `repos/${repository}/rules/branches/${branch}`
  ]);
  const pages: unknown = JSON.parse(result.stdout);
  return Array.isArray(pages) && pages.some((page: unknown) => branchRulesHaveRequiredChecks(page));
}

async function assertAutoMergeGateReady(
  repository: string,
  branch: string,
  runner: CommandRunner
): Promise<void> {
  const ready =
    (await classicProtectionReady(repository, branch, runner)) ||
    (await rulesetProtectionReady(repository, branch, runner));
  if (!ready) {
    throw new Error(
      `Auto-merge requires required status checks on ${branch}; configure branch protection before enabling auto-merge.`
    );
  }
}

async function ensureLabels(labels: readonly string[], runner: CommandRunner): Promise<void> {
  await Promise.all(
    labels.map((label: string): Promise<unknown> =>
      run(
        runner,
        [
          "gh",
          "label",
          "create",
          label,
          "--color",
          labelColor(label),
          "--description",
          "Managed by update automation",
          "--force"
        ],
        {
          capture: false
        }
      )
    )
  );
}

async function createOrUpdatePullRequest(
  config: PullRequestConfig,
  runner: CommandRunner,
  repository?: string
): Promise<void> {
  if (config.autoMerge && (repository === undefined || repository.length === 0)) {
    throw new Error("Repository is required to enable auto-merge");
  }

  if (config.dryRun) {
    await writeStdout(JSON.stringify(config, null, 2));
    return;
  }

  if (!(await gitHasChanges(runner, ["--cached"]))) {
    return;
  }
  const remoteTip = await fetchRemoteTip(config.branch, runner);
  const sameTree = remoteTip !== null && !(await gitHasChanges(runner, ["--cached", remoteTip]));
  if (!sameTree && remoteTip !== config.expectedRemoteTip) {
    throw new Error(`Remote update branch ${config.branch} changed since preparation`);
  }

  const existing = await existingPullRequest(config.branch, runner);
  const prNumber = existing?.number;
  if (!config.autoMerge && existing?.autoMerge === true) {
    await run(runner, ["gh", "pr", "merge", existing.number, "--disable-auto"], { capture: false });
  }
  if (!sameTree) {
    await run(runner, ["git", "commit", "--signoff", "-m", config.title, "-m", config.body], {
      capture: false
    });
    await run(
      runner,
      [
        "git",
        "push",
        `--force-with-lease=refs/heads/${config.branch}:${config.expectedRemoteTip ?? ""}`,
        "origin",
        `HEAD:refs/heads/${config.branch}`
      ],
      { capture: false }
    );
  }

  if (prNumber === undefined) {
    await ensureLabels(config.labels, runner);
  }
  const prCommand = pullRequestCommand(prNumber, config);
  if (prCommand !== null) {
    await run(runner, prCommand, { capture: false });
  }

  const published = existing ?? (await existingPullRequest(config.branch, runner));
  if (published === undefined) {
    throw new Error("Expected an open pull request after publication");
  }
  if (config.autoMerge && repository !== undefined) {
    await assertAutoMergeGateReady(repository, BASE_BRANCH, runner);
    if (sameTree && existing?.autoMerge === true) {
      return;
    }
    let head = remoteTip;
    if (!sameTree || head === null) {
      const commit = await run(runner, ["git", "rev-parse", "HEAD"]);
      head = commit.stdout;
    }
    await run(
      runner,
      ["gh", "pr", "merge", published.number, "--auto", "--squash", "--match-head-commit", head],
      { capture: false }
    );
  }
}

async function main(args: readonly string[]): Promise<void> {
  const config = parseConfig(args);
  await createOrUpdatePullRequest(
    config,
    bunCommandRunner,
    config.autoMerge ? repositoryName() : undefined
  );
}

if (import.meta.main) {
  void main(Bun.argv.slice(2));
}

export {
  classicProtectionHasRequiredChecks,
  createOrUpdatePullRequest,
  parseConfig,
  branchRulesHaveRequiredChecks
};
export type { PullRequestConfig };
