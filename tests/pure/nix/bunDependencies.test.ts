import { describe, it } from "bun:test";
import {
  directDependencyVersions,
  versionChanges
} from "coolheadedCi/update/run/bunDependencies.ts";
import { assertEquals } from "coolheadedTestSupport/assert.ts";

describe("Bun dependencies update helpers", (): void => {
  it("returns resolved runtime and scoped development versions while excluding transitives", (): void => {
    assertEquals(
      directDependencyVersions({
        packages: {
          "@types/bun": ["@types/bun@1.4.4", "", {}],
          effect: ["effect@3.21.2", "", {}],
          transitive: ["transitive@9.0.0", "", {}]
        },
        workspaces: {
          "": {
            dependencies: { effect: "^3.0.0" },
            devDependencies: { "@types/bun": "^1.0.0" }
          }
        }
      }),
      {
        "@types/bun": "1.4.4",
        effect: "3.21.2"
      }
    );
  });

  it("summarizes direct dependency version changes", (): void => {
    assertEquals(
      versionChanges(
        {
          effect: "3.21.2",
          "fast-check": "3.23.2"
        },
        {
          effect: "3.21.3",
          "fast-check": "3.23.2"
        }
      ),
      "effect: 3.21.2 -> 3.21.3"
    );
  });
});
