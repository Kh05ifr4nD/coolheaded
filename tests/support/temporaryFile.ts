import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

async function withTemporaryFile(
  initial: string | Readonly<Iterable<number>>,
  operation: (file: string) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "coolheaded-"));
  try {
    const file = path.join(directory, "fixture");
    await writeFile(file, typeof initial === "string" ? initial : Uint8Array.from(initial), {
      flag: "wx"
    });
    await operation(file);
  } finally {
    await rm(directory, { recursive: true });
  }
}

export { withTemporaryFile };
