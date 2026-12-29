type ConformanceViolation = Error & Readonly<{ kind: "conformance" }>;
type InputDecodeError = Error & Readonly<{ kind: "inputDecode"; source: string }>;
type InternalInvariantError = Error & Readonly<{ kind: "internalInvariant" }>;
type LayoutCommand = "cue" | "git";
type ToolExecutionError = Error &
  Readonly<{
    args: readonly string[];
    command: LayoutCommand;
    executable: string;
    exitCode: number | undefined;
    kind: "toolExecution";
    stderr: string;
  }>;
type RepositorySnapshot = Readonly<{
  enumeration: string;
  indexTree: string;
  layout: string;
}>;
type SnapshotChangedError = Error &
  Readonly<{
    after: RepositorySnapshot;
    before: RepositorySnapshot;
    kind: "snapshotChanged";
  }>;
type LayoutError =
  | ConformanceViolation
  | InputDecodeError
  | InternalInvariantError
  | SnapshotChangedError
  | ToolExecutionError;
type LayoutNode = true | Layout;
interface Layout {
  readonly [name: string]: LayoutNode;
}

export type {
  ConformanceViolation,
  InputDecodeError,
  InternalInvariantError,
  Layout,
  LayoutCommand,
  LayoutError,
  RepositorySnapshot,
  SnapshotChangedError,
  ToolExecutionError
};
