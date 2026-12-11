import { SUPPORTED_SYSTEMS, SYSTEM_TARGETS } from "coolheaded/system/target.ts";
import { describe, it } from "bun:test";
import { assertEquals } from "coolheadedTestSupport/assert.ts";
import { readFile } from "node:fs/promises";

const REPOSITORY_ROOT = new globalThis.URL("../../../../", import.meta.url).pathname;

async function readRepositoryFile(path: string): Promise<string> {
  return await readFile(`${REPOSITORY_ROOT}${path}`, "utf8");
}

async function fileContains(path: string, needle: string): Promise<boolean> {
  const content = await readRepositoryFile(path);
  return content.includes(needle);
}

function systemsJsonTargets(): readonly string[] {
  return SYSTEM_TARGETS.map(({ system }) => system);
}

describe("supported systems", (): void => {
  it("derives supported systems from the shared system target contract", (): void => {
    assertEquals(SUPPORTED_SYSTEMS, systemsJsonTargets());
  });

  it("keeps flake-parts systems sourced from the shared system target contract", async (): Promise<void> => {
    assertEquals(
      await fileContains("flake.nix", "builtins.readFile ./lib/ts/system/targets.json"),
      true
    );
    assertEquals(await fileContains("flake.nix", "systems = supportedSystems;"), true);
  });

  it("keeps packageLib targets sourced from the shared system target contract", async (): Promise<void> => {
    assertEquals(
      await fileContains("lib/nix/base.nix", "builtins.readFile ../ts/system/targets.json"),
      true
    );
    assertEquals(await fileContains("lib/nix/base.nix", "targetAttrs"), true);
  });

  it("keeps uv lock environments sourced from the shared system target contract", async (): Promise<void> => {
    assertEquals(
      await fileContains("lib/nix/python.nix", "environments = base.pythonEnvironmentMarkers;"),
      true
    );
  });
});
