import {
  bunSnapshotBuildCommand,
  bunSnapshotHash,
  isBunSnapshotHashMismatch,
  parsedNixHash,
  replaceBunSnapshotHash
} from "coolheaded/repo/bunSnapshot.ts";
import { describe, it } from "bun:test";
import { assertEquals } from "coolheadedTestSupport/assert.ts";

describe("Bun snapshot helpers", (): void => {
  it("extracts Bun snapshot hashes from the Bun snapshot module", (): void => {
    assertEquals(
      bunSnapshotHash(
        `
        {
          hash = "sha256-bunDependencies=";
        }
        `
      ),
      "sha256-bunDependencies="
    );
  });

  it("replaces the Bun snapshot hash", (): void => {
    const content = `
      hash = "sha256-old=";
    `;

    assertEquals(
      replaceBunSnapshotHash(content, "sha256-new="),
      `
      hash = "sha256-new=";
    `
    );
  });

  it("builds the Bun snapshot check directly", (): void => {
    assertEquals(bunSnapshotBuildCommand("x86_64-linux"), [
      "nix",
      "build",
      ".#checks.x86_64-linux.bunDependencies",
      "--no-link",
      "--print-build-logs"
    ]);
  });

  it("parses fixed-output hashes from Nix mismatch output", (): void => {
    const output = `
      error: hash mismatch in fixed-output derivation '/nix/store/example-coolheaded-bun-dependencies.drv'
               specified: sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
                    got:    sha256-X6QHXER9IFm04+VKZpAO21iEOckyn9Rkg35knjjM+E8=
    `;

    assertEquals(parsedNixHash(output), "sha256-X6QHXER9IFm04+VKZpAO21iEOckyn9Rkg35knjjM+E8=");
    assertEquals(isBunSnapshotHashMismatch(output), true);
    assertEquals(isBunSnapshotHashMismatch("error: hash mismatch in another derivation"), false);
  });
});
