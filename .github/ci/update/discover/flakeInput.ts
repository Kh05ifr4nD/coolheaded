import { isRecord } from "coolheaded/core/record.ts";

interface MatrixItem {
  readonly currentVersion: string;
  readonly name: string;
}

function inputNodes(lock: unknown): Readonly<{
  readonly inputs: Readonly<Record<string, string>>;
  readonly nodes: Readonly<Record<string, unknown>>;
}> {
  if (!isRecord(lock) || !isRecord(lock["nodes"])) {
    return { inputs: {}, nodes: {} };
  }
  const { nodes } = lock;
  const rootName = lock["root"] ?? "root";
  const root = typeof rootName === "string" ? nodes[rootName] : undefined;
  if (!isRecord(root) || !isRecord(root["inputs"])) {
    return { inputs: {}, nodes };
  }

  const inputs: Record<string, string> = {};
  for (const [name, nodeName] of Object.entries(root["inputs"])) {
    if (typeof nodeName === "string") {
      inputs[name] = nodeName;
    }
  }

  return { inputs, nodes };
}

function lockedRevision(node: unknown): string {
  if (!isRecord(node) || !isRecord(node["locked"])) {
    return "unknown";
  }

  const { locked } = node;
  const { rev } = locked;
  return typeof rev === "string" ? rev.slice(0, 8) : "unknown";
}

function flakeInputUpdates(lock: unknown, names: readonly string[] | null): readonly MatrixItem[] {
  const { inputs, nodes } = inputNodes(lock);
  const selectedNames = names === null ? Object.keys(inputs).toSorted() : [...new Set(names)];

  return selectedNames.flatMap((name: string): readonly MatrixItem[] => {
    const nodeName = inputs[name];
    const node = nodeName === undefined ? undefined : nodes[nodeName];
    if (node === undefined) {
      return [];
    }

    return [
      {
        currentVersion: lockedRevision(node),
        name
      }
    ];
  });
}

function flakeInputRevision(lock: unknown, name: string): string {
  const { inputs, nodes } = inputNodes(lock);
  const nodeName = inputs[name];
  return nodeName === undefined ? "unknown" : lockedRevision(nodes[nodeName]);
}

export { flakeInputRevision, flakeInputUpdates };
export type { MatrixItem };
