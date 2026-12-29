import type {
  CommandRequest,
  CommandResult,
  CommandRunner
} from "coolheaded/core/commandRunner.ts";
import { assertAsyncProperty, defineReplayTarget } from "coolheadedTestSupport/fastCheck.ts";
import { assertEquals, assertRejects } from "coolheadedTestSupport/assert.ts";
import { CommandExitError } from "coolheadedCi/process.ts";
import { createOrUpdatePullRequest } from "coolheadedCi/update/pullRequest.ts";
import fc from "fast-check";
import { test } from "bun:test";

const branch = "update/package/example";
const repository = "owner/repository";
const success = { code: 0, stderr: "", stdout: "" };
const interrupted = { code: 1, stderr: "interrupted", stdout: "" };
const faults = ["commit", "push", "create", "merge", "none"] as const;
type Fault = (typeof faults)[number];
type Attempt = Readonly<{ auto: boolean; fault: Fault; version: number }>;

function reply(stdout: string): CommandResult {
  return { ...success, stdout };
}

// Model only externally observable Git and PR state. Every retry has a fresh checkout.
class Remote {
  public tree: string | null = null;
  public head: string | null = null;
  public exists = false;
  public auto = false;
  public pushes = 0;
  public creations = 0;

  private pr(command: readonly string[], attempt: Attempt, checked: boolean): CommandResult {
    const argument = command[2] ?? "";
    const desired = `tree-${attempt.version}`;
    switch (argument) {
      case "list": {
        return reply(
          JSON.stringify(
            this.exists
              ? [{ autoMergeRequest: this.auto ? {} : null, isCrossRepository: false, number: 42 }]
              : []
          )
        );
      }
      case "create": {
        assertEquals(this.tree, desired);
        assertEquals(this.exists, false);
        if (attempt.fault === "create") {
          return interrupted;
        }
        this.exists = true;
        this.creations += 1;
        return success;
      }
      case "edit": {
        throw new Error("Preserved pull request metadata must remain unchanged");
      }
      case "merge": {
        assertEquals(this.exists, true);
        if (command.includes("--disable-auto")) {
          this.auto = false;
          return success;
        }
        assertEquals(checked, true);
        assertEquals(command.includes("--auto"), true);
        assertEquals(command[command.indexOf("--match-head-commit") + 1], this.head);
        if (attempt.fault === "merge") {
          return interrupted;
        }
        this.auto = true;
        return success;
      }
      default: {
        throw new Error(`Unexpected PR operation: ${argument}`);
      }
    }
  }

  public async publish(attempt: Attempt, expectedRemoteTip: string | null): Promise<void> {
    const desired = `tree-${attempt.version}`;
    let committed = false;
    let checked = false;
    const runner: CommandRunner = {
      run: (request: CommandRequest): Promise<CommandResult> => {
        const { command } = request;
        const [executable, action = "", argument = ""] = command;
        if (executable === "git") {
          switch (action) {
            case "ls-remote": {
              return Promise.resolve(
                this.head === null
                  ? { ...success, code: 2 }
                  : reply(`${this.head}\trefs/heads/${branch}`)
              );
            }
            case "fetch": {
              assertEquals(command[3], `refs/heads/${branch}`);
              return Promise.resolve(success);
            }
            case "diff": {
              assertEquals(command[3], "--cached");
              if (command.length > 4) {
                assertEquals(command[4], this.head);
                if (this.tree === desired) {
                  return Promise.resolve(success);
                }
              }
              return Promise.resolve({ ...success, code: 1 });
            }
            case "commit": {
              if (attempt.fault === "commit") {
                return Promise.resolve(interrupted);
              }
              committed = true;
              return Promise.resolve(success);
            }
            case "push": {
              assertEquals(committed, true);
              assertEquals(argument, `--force-with-lease=refs/heads/${branch}:${this.head ?? ""}`);
              if (!attempt.auto) {
                assertEquals(this.auto, false);
              }
              if (attempt.fault === "push") {
                return Promise.resolve(interrupted);
              }
              this.pushes += 1;
              this.tree = desired;
              this.head = `commit-${this.pushes}`;
              return Promise.resolve(success);
            }
            case "rev-parse": {
              assertEquals(argument, committed ? "HEAD" : "FETCH_HEAD");
              return Promise.resolve(reply(this.head ?? ""));
            }
            default: {
              throw new Error(`Unexpected Git operation: ${action}`);
            }
          }
        }
        if (executable === "gh" && action === "api") {
          checked = true;
          return Promise.resolve(reply(JSON.stringify({ contexts: ["check"] })));
        }
        if (executable !== "gh" || action !== "pr") {
          throw new Error(`Unexpected operation: ${command.join(" ")}`);
        }
        return Promise.resolve(this.pr(command, attempt, checked));
      }
    };
    await createOrUpdatePullRequest(
      {
        autoMerge: attempt.auto,
        body: "",
        branch,
        dryRun: false,
        expectedRemoteTip,
        labels: [],
        preserveExisting: true,
        title: "example"
      },
      runner,
      repository
    );
  }
}

const propertyName =
  "a successful retry converges after any interruption and never repeats a durable write";
test(propertyName, async (): Promise<void> => {
  const attempt = fc.record({
    auto: fc.boolean(),
    fault: fc.constantFrom(...faults),
    version: fc.integer({ max: 3, min: 1 })
  });
  await assertAsyncProperty(
    defineReplayTarget("tests/pure/ci/updateState.test.ts", propertyName),
    fc.asyncProperty(
      fc.array(attempt, { maxLength: 12, minLength: 1 }),
      async (history: readonly Attempt[]): Promise<void> => {
        const remote = new Remote();
        const expectedTrees: string[] = [];
        async function step(index: number): Promise<void> {
          const next = history[index];
          if (next === undefined) {
            return;
          }
          const snapshot = remote.head;
          const desired = `tree-${next.version}`;
          const changed = desired !== expectedTrees.at(-1);
          const fails =
            (changed && (next.fault === "commit" || next.fault === "push")) ||
            (expectedTrees.length === 0 && next.fault === "create") ||
            (next.auto && (changed || history[index - 1]?.auto !== true) && next.fault === "merge");
          if (fails) {
            await assertRejects(
              () => remote.publish(next, snapshot),
              CommandExitError,
              "interrupted"
            );
            if (next.fault === "push" || next.fault === "commit") {
              assertEquals(remote.tree, expectedTrees.at(-1) ?? null);
            }
          } else {
            await remote.publish(next, snapshot);
          }
          if (changed) {
            expectedTrees.push(desired);
          }
          await remote.publish({ ...next, fault: "none" }, snapshot);
          assertEquals(remote.tree, desired);
          assertEquals(remote.auto, next.auto);
          assertEquals(remote.pushes, expectedTrees.length);
          assertEquals(remote.creations, 1);
          await step(index + 1);
        }
        await step(0);
      }
    )
  );
});

test("a stale artifact with a different tree leaves the newer PR and auto-merge untouched", async () => {
  const remote = new Remote();
  await remote.publish({ auto: true, fault: "none", version: 1 }, null);
  const snapshot = remote.head;
  await remote.publish({ auto: true, fault: "none", version: 2 }, snapshot);
  const latest = remote.head;
  await assertRejects(
    () => remote.publish({ auto: false, fault: "none", version: 3 }, snapshot),
    Error,
    "changed since preparation"
  );
  assertEquals(remote.head, latest);
  assertEquals(remote.tree, "tree-2");
  assertEquals(remote.auto, true);
  assertEquals(remote.creations, 1);
  assertEquals(remote.pushes, 2);
});
