import { expect, test } from "bun:test";
import { expectDenied, inSandbox } from "coolheadedTestSupport/sandbox.ts";

test("pure tests cannot access the checkout, execute Git or open TCP connections", async (): Promise<void> => {
  await inSandbox("pure", import.meta.path, async (): Promise<void> => {
    const git = Bun.env["COOLHEADED_GIT"];
    if (git === undefined) {
      throw new Error("Missing Git executable");
    }
    expect(() => Bun.spawn([git, "--version"])).toThrow(
      /EACCES|EPERM|permission denied|operation not permitted/iu
    );
    await expectDenied(() => globalThis.fetch("http://127.0.0.1:8080"));
  });
});
