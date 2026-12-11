import {
  DEFAULT_FAST_CHECK_RUNS,
  DEFAULT_FAST_CHECK_SEED,
  FastCheckFailureError,
  InvalidFastCheckEnvironmentError,
  MAX_FAST_CHECK_RUNS,
  assertProperty,
  defineReplayTarget,
  fastCheckConfig
} from "coolheadedTestSupport/fastCheck.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertStringIncludes,
  assertThrows
} from "coolheadedTestSupport/assert.ts";
import { describe, it, test } from "bun:test";
import fc from "fast-check";

const deterministicReplayName =
  "fast-check reports a deterministic replay command with 'quoted' target";
const adjacentPropertyName = "fast-check keeps replay paths isolated from adjacent properties";

function failingIntegerProperty(): fc.IPropertyWithHooks<[number]> {
  return fc.property(fc.integer(), (_value: number): boolean => false);
}

function capturedFailure(
  target: ReturnType<typeof defineReplayTarget>,
  environment?: Readonly<Record<string, string | undefined>>
): FastCheckFailureError {
  try {
    assertProperty(target, failingIntegerProperty(), environment);
  } catch (error: unknown) {
    assertInstanceOf(error, FastCheckFailureError);
    return error;
  }

  throw new Error("Expected property failure");
}

describe("fast-check replay support", (): void => {
  it("uses stable deterministic defaults", (): void => {
    assertEquals(fastCheckConfig({}), {
      runs: DEFAULT_FAST_CHECK_RUNS,
      seed: DEFAULT_FAST_CHECK_SEED
    });
  });

  it("rejects invalid present environment before executing a property", (): void => {
    for (const environment of [
      { FAST_CHECK_SEED: "" },
      { FAST_CHECK_SEED: "+1" },
      { FAST_CHECK_SEED: "01" },
      { FAST_CHECK_SEED: "2147483648" },
      { FAST_CHECK_RUNS: "" },
      { FAST_CHECK_RUNS: "0" },
      { FAST_CHECK_RUNS: "01" },
      { FAST_CHECK_RUNS: String(MAX_FAST_CHECK_RUNS + 1) },
      { FAST_CHECK_PATH: "0" },
      { FAST_CHECK_PATH: "", FAST_CHECK_SEED: "1" },
      { FAST_CHECK_PATH: "00", FAST_CHECK_SEED: "1" },
      { FAST_CHECK_PATH: "0:01", FAST_CHECK_SEED: "1" },
      { FAST_CHECK_PATH: "0::1", FAST_CHECK_SEED: "1" }
    ] satisfies readonly Readonly<Record<string, string>>[]) {
      assertThrows((): void => {
        fastCheckConfig(environment);
      }, InvalidFastCheckEnvironmentError);
    }

    let executed = false;
    const target = defineReplayTarget(
      "tests/pure/core/fastCheck.test.ts",
      "fast-check replay support rejects invalid environment"
    );
    assertThrows((): void => {
      assertProperty(
        target,
        fc.property(fc.constant(null), (): boolean => {
          executed = true;
          return true;
        }),
        { FAST_CHECK_RUNS: "0" }
      );
    }, InvalidFastCheckEnvironmentError);
    assertEquals(executed, false);
  });

  it("rejects duplicate replay targets", (): void => {
    defineReplayTarget(
      "tests/pure/core/fastCheck.test.ts",
      "fast-check replay support duplicate target"
    );
    assertThrows(
      (): void => {
        defineReplayTarget(
          "tests/pure/core/fastCheck.test.ts",
          "fast-check replay support duplicate target"
        );
      },
      TypeError,
      "Duplicate fast-check replay target"
    );
  });

  it("unsets explicitly declared environment variables in replay commands", (): void => {
    const target = defineReplayTarget(
      "tests/pure/core/fastCheck.test.ts",
      "fast-check replay support permits declared replay environment",
      undefined,
      ["GH_TOKEN", "GITHUB_TOKEN"]
    );
    const failure = capturedFailure(target, {
      FAST_CHECK_RUNS: "1",
      FAST_CHECK_SEED: "42"
    });

    assertStringIncludes(
      failure.message,
      "FAST_CHECK_RUNS='1' env -u GH_TOKEN -u GITHUB_TOKEN bun test"
    );
  });

  it("rejects unsafe and duplicate unset environment variables", (): void => {
    for (const [index, unsetEnvironmentVariables] of [
      ["GH_TOKEN,GITHUB_TOKEN"],
      ["GH_TOKEN", "GH_TOKEN"],
      ["FAST_CHECK_SEED"],
      ["FAST_CHECK_REPLAY_ARGUMENT"]
    ].entries()) {
      assertThrows((): void => {
        defineReplayTarget(
          "tests/pure/core/fastCheck.test.ts",
          `fast-check replay support rejects replay environment ${index}`,
          undefined,
          unsetEnvironmentVariables
        );
      }, InvalidFastCheckEnvironmentError);
    }
  });
});

test(deterministicReplayName, (): void => {
  const target = defineReplayTarget("tests/pure/core/fastCheck.test.ts", deterministicReplayName);
  const replaying = Bun.env["FAST_CHECK_PATH"] !== undefined;
  const failure = capturedFailure(
    target,
    replaying
      ? undefined
      : {
          FAST_CHECK_RUNS: "23",
          FAST_CHECK_SEED: "42"
        }
  );
  if (replaying) {
    throw failure;
  }

  assertStringIncludes(
    failure.message,
    `FAST_CHECK_SEED='${failure.seed}' FAST_CHECK_PATH='${failure.counterexamplePath}' ` +
      "FAST_CHECK_RUNS='23' bun test"
  );
  assertStringIncludes(
    failure.message,
    `--test-name-pattern '^fast-check reports a deterministic replay command with '"'"'quoted'"'"' target$'`
  );
  assertStringIncludes(failure.message, "'tests/pure/core/fastCheck.test.ts'");
});

test(adjacentPropertyName, (): void => {
  let runs = 0;
  const target = defineReplayTarget("tests/pure/core/fastCheck.test.ts", adjacentPropertyName);
  assertProperty(
    target,
    fc.property(fc.constant(null), (): boolean => {
      runs += 1;
      return true;
    }),
    {}
  );
  assertEquals(runs, DEFAULT_FAST_CHECK_RUNS);
});
