import { UpdateError, requestedOrNewerPinVersion } from "coolheaded/core/updateScript.ts";
import { assertInstanceOf, assertThrows } from "coolheadedTestSupport/assert.ts";
import { describe, it } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { Effect } from "effect";
import { assertVersionAdvanced } from "coolheadedCi/update/run/package.ts";
import { calendarVersionScheme } from "coolheaded/core/version.ts";
import { makeTemporaryFile } from "coolheadedTestSupport/temporaryFile.ts";

describe("package update version gate", (): void => {
  it("accepts a release after its prerelease", (): void => {
    assertVersionAdvanced("example", "1.0.0-rc.1", "1.0.0");
  });

  it("accepts a calendar release version for a package with that scheme", (): void => {
    assertVersionAdvanced("example", "2026.06.09", "2026.07.04", calendarVersionScheme);
  });

  it("updates legacy Nix unstable pins while rejecting equal dates and rollbacks", (): void => {
    assertVersionAdvanced(
      "harmonyOs-sans",
      "0-unstable-2023-02-26",
      "0-unstable-2024-01-01",
      calendarVersionScheme
    );
    for (const version of ["0-unstable-2023-02-26", "2023.02.26", "0-unstable-2023-02-25"]) {
      assertThrows(
        (): void => {
          assertVersionAdvanced(
            "harmonyOs-sans",
            "0-unstable-2023-02-26",
            version,
            calendarVersionScheme
          );
        },
        UpdateError,
        "without a version advance"
      );
    }
  });

  it("rejects build metadata as a version advance", (): void => {
    assertThrows(
      (): void => {
        assertVersionAdvanced("example", "1.0.0+build.1", "1.0.0+build.2");
      },
      UpdateError,
      "without a version advance"
    );
  });

  it("rejects a prerelease after its release", (): void => {
    assertThrows(
      (): void => {
        assertVersionAdvanced("example", "1.0.0", "1.0.0-rc.1");
      },
      UpdateError,
      "without a version advance"
    );
  });

  it("rejects malformed current and new versions with typed errors", (): void => {
    assertThrows(
      (): void => {
        assertVersionAdvanced("example", "01.0.0", "1.0.1");
      },
      UpdateError,
      "invalid current SemVer"
    );
    assertThrows(
      (): void => {
        assertVersionAdvanced("example", "1.0.0", "1.0.1-");
      },
      UpdateError,
      "produced invalid SemVer"
    );
  });
});

describe("requested pin version validation", (): void => {
  it("rejects a malformed explicit override", async (): Promise<void> => {
    const error = await Effect.runPromise(
      Effect.flip(
        requestedOrNewerPinVersion(
          ["1.0.0-"],
          (): Effect.Effect<string> => Effect.succeed("1.0.0"),
          "./unused.json"
        )
      )
    );
    assertInstanceOf(error, UpdateError);
  });

  it("rejects a malformed current pin version", async (): Promise<void> => {
    const pinPath = await makeTemporaryFile();
    try {
      await writeFile(pinPath, JSON.stringify({ version: "1.0.0-" }));
      const error = await Effect.runPromise(
        Effect.flip(
          requestedOrNewerPinVersion(
            [],
            (): Effect.Effect<string> => Effect.succeed("1.0.0"),
            pinPath
          )
        )
      );
      assertInstanceOf(error, UpdateError);
    } finally {
      await rm(pinPath);
    }
  });

  it("rejects a malformed fetched candidate", async (): Promise<void> => {
    const pinPath = await makeTemporaryFile();
    try {
      await writeFile(pinPath, JSON.stringify({ version: "1.0.0" }));
      const error = await Effect.runPromise(
        Effect.flip(
          requestedOrNewerPinVersion(
            [],
            (): Effect.Effect<string> => Effect.succeed("1.0.0-"),
            pinPath
          )
        )
      );
      assertInstanceOf(error, UpdateError);
    } finally {
      await rm(pinPath);
    }
  });
});
