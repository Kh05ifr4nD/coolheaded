import { assertEquals } from "coolheadedTestSupport/assert.ts";
import { test } from "bun:test";

async function failedScript(effect: string, expected: string): Promise<void> {
  const source = `
    import { Effect } from "effect";
    import { runUpdateScript, writeTextFile } from "coolheaded/core/updateScript.ts";
    import { pathToFileURL } from "node:url";
    runUpdateScript(pathToFileURL(Bun.main).href, () => ${effect});`;
  const child = Bun.spawn(["bun", "-e", source], { stderr: "pipe" });
  const stderr = await new globalThis.Response(child.stderr).text();
  assertEquals(await child.exited, 1);
  assertEquals(stderr.includes(expected), true, `CLI stderr: ${stderr}`);
}

test("CLI update script reports defects and exits nonzero", async (): Promise<void> => {
  await failedScript('Effect.die(new Error("defect sentinel"))', "defect sentinel");
});

test("CLI update script reports filesystem failures and exits nonzero", async (): Promise<void> => {
  await failedScript('writeTextFile("/dev/null/pin.json", "test")', "/dev/null/pin.json");
});
