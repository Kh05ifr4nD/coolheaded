import type {
  ConformanceViolation,
  InputDecodeError,
  InternalInvariantError,
  Layout,
  LayoutCommand,
  LayoutError,
  RepositorySnapshot,
  SnapshotChangedError,
  ToolExecutionError
} from "coolheaded/repo/layout/types.ts";

function conformanceViolation(message: string): ConformanceViolation {
  return Object.assign(new Error(message), {
    kind: "conformance" as const,
    name: "ConformanceViolation"
  });
}

function toolExecutionError(
  command: LayoutCommand,
  executable: string,
  args: readonly string[],
  exitCode: number | undefined,
  stderr: string
): ToolExecutionError {
  const detail = stderr.length === 0 ? "" : `: ${stderr}`;
  const status = exitCode === undefined ? "failed to start" : `exit ${exitCode}`;
  return Object.assign(new Error(`Failed to run ${command} (${executable}): ${status}${detail}`), {
    args: [...args],
    command,
    executable,
    exitCode,
    kind: "toolExecution" as const,
    name: "ToolExecutionError",
    stderr
  });
}

function inputDecodeError(source: string, message: string): InputDecodeError {
  return Object.assign(new Error(`Failed to decode ${source}: ${message}`), {
    kind: "inputDecode" as const,
    name: "InputDecodeError",
    source
  });
}

function internalInvariantError(message: string): InternalInvariantError {
  return Object.assign(new Error(message), {
    kind: "internalInvariant" as const,
    name: "InternalInvariantError"
  });
}

function snapshotChangedError(
  before: RepositorySnapshot,
  after: RepositorySnapshot
): SnapshotChangedError {
  return Object.assign(new Error("repository changed while layout was being checked"), {
    after,
    before,
    kind: "snapshotChanged" as const,
    name: "SnapshotChangedError"
  });
}

class Directory extends Map<string, true | Directory> {
  public asLayout(): Layout {
    const entries: [string, true | Layout][] = [];
    for (const [key, value] of this) {
      entries.push([key, value === true ? true : value.asLayout()]);
    }
    return Object.fromEntries(entries);
  }
}

function layout(paths: readonly string[]): Layout {
  const root: Directory = new Directory();
  for (const path of paths) {
    let current = root;
    const parts = path.split("/");
    for (const [position, part] of parts.entries()) {
      if (part.length === 0) {
        throw internalInvariantError(`Invalid git path: ${path}`);
      }
      const existing = current.get(part);
      if (position === parts.length - 1) {
        if (existing !== undefined && existing !== true) {
          throw internalInvariantError(`Git path conflicts with directory: ${path}`);
        }
        current.set(part, true);
      } else {
        if (existing === true) {
          throw internalInvariantError(`Git path conflicts with file: ${path}`);
        }
        const child: Directory = existing ?? new Directory();
        current.set(part, child);
        current = child;
      }
    }
  }
  return root.asLayout();
}

function isErrorRecord(error: unknown): error is Error & Readonly<Record<string, unknown>> {
  return typeof error === "object" && error !== null && error instanceof Error;
}

function isLayoutError(error: unknown): error is LayoutError {
  if (!isErrorRecord(error)) {
    return false;
  }

  const { kind } = error;
  return (
    kind === "conformance" ||
    kind === "inputDecode" ||
    kind === "internalInvariant" ||
    kind === "snapshotChanged" ||
    kind === "toolExecution"
  );
}

function isToolExecutionError(error: unknown): error is ToolExecutionError {
  return isLayoutError(error) && error.kind === "toolExecution";
}

export {
  conformanceViolation,
  layout,
  inputDecodeError,
  internalInvariantError,
  isLayoutError,
  isToolExecutionError,
  snapshotChangedError,
  toolExecutionError
};
