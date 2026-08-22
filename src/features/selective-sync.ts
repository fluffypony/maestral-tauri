import type { RemoteFolder } from "../api/contracts";

export type SelectionState = "included" | "excluded" | "mixed";

export interface FolderTreeNode extends RemoteFolder {
  children: FolderTreeNode[] | null;
  expanded: boolean;
  loading: boolean;
}
export function createFolderNode(folder: RemoteFolder): FolderTreeNode {
  return { ...folder, children: null, expanded: false, loading: false };
}

export function selectionState(path: string, excludedItems: readonly string[]): SelectionState {
  const target = normalise(path);
  const excluded = excludedItems.map(normalise);
  if (excluded.some((item) => target === item || target.startsWith(`${item}/`))) {
    return "excluded";
  }
  if (excluded.some((item) => item.startsWith(`${target}/`))) {
    return "mixed";
  }
  return "included";
}

export function replaceNode(
  nodes: FolderTreeNode[],
  path: string,
  change: (node: FolderTreeNode) => FolderTreeNode,
): FolderTreeNode[] {
  return nodes.map((node) => {
    if (node.path_lower === path.toLowerCase()) return change(node);
    if (!node.children) return node;
    return { ...node, children: replaceNode(node.children, path, change) };
  });
}

function normalise(path: string): string {
  const value = path.toLowerCase().replace(/\/+$/, "");
  return value || "/";
}
