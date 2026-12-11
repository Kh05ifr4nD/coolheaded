import { open } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

async function makeTemporaryFile(): Promise<string> {
  const temporaryPath = path.join(tmpdir(), `coolheaded-${randomUUID()}`);
  const file = await open(temporaryPath, "wx");
  await file.close();
  return temporaryPath;
}

export { makeTemporaryFile };
