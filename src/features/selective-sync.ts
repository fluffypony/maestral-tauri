import type { RemoteFolder, SelectiveSyncMode } from "../api/contracts";

export type SelectionState = "included" | "excluded" | "mixed";

export interface FolderTreeNode extends RemoteFolder {
  children: FolderTreeNode[] | null;
  expanded: boolean;
  loading: boolean;
}
export function createFolderNode(folder: RemoteFolder): FolderTreeNode {
  return { ...folder, children: null, expanded: false, loading: false };
}

export function canonicalSelectionPaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths.map(normalise))].sort();
  return unique.filter(
    (path, index) => !unique.some((candidate, other) => other !== index && isChild(path, candidate)),
  );
}

export function selectionState(
  path: string,
  mode: SelectiveSyncMode,
  selectedPaths: readonly string[],
): SelectionState {
  const target = normalise(path);
  const selected = canonicalSelectionPaths(selectedPaths);
  const selectedByAncestor = selected.some((item) => target === item || isChild(target, item));
  const hasSelectedDescendant = selected.some((item) => isChild(item, target));

  if (mode === "include") {
    if (selectedByAncestor) return "included";
    return hasSelectedDescendant ? "mixed" : "excluded";
  }

  if (selectedByAncestor) return "excluded";
  return hasSelectedDescendant ? "mixed" : "included";
}

export function selectionIsInherited(path: string, selectedPaths: readonly string[]): boolean {
  const target = normalise(path);
  return canonicalSelectionPaths(selectedPaths).some((item) => isChild(target, item));
}

export function setPathSync(
  mode: SelectiveSyncMode,
  selectedPaths: readonly string[],
  path: string,
  shouldSync: boolean,
): string[] {
  const target = normalise(path);
  const selected = canonicalSelectionPaths(selectedPaths);
  const shouldSelectPath = mode === "include" ? shouldSync : !shouldSync;

  if (shouldSelectPath) {
    if (selected.some((item) => target === item || isChild(target, item))) return selected;
    return canonicalSelectionPaths([
      ...selected.filter((item) => !isChild(item, target)),
      target,
    ]);
  }

  return selected.filter((item) => item !== target && !isChild(item, target));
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

function isChild(path: string, parent: string): boolean {
  return parent === "/" ? path !== "/" && path.startsWith("/") : path.startsWith(`${parent}/`);
}
