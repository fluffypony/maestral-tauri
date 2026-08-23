import type {
  SelectiveSyncMode,
  SelectiveSyncStatus,
  SharedLink,
} from "../api/contracts";
import {
  canonicalSelectionPaths,
  selectionIsInherited,
  setPathSync,
} from "./selective-sync";

export const FILE_ACTION_PROTOCOL_VERSION = 2 as const;
export type FileActionName =
  | "share"
  | "copy_link"
  | "view_on_dropbox"
  | "stop_syncing"
  | "choose_folders";

export interface FileActionItem {
  localPath: string;
  providerPath: string;
  isDirectory: boolean;
}

export interface FileActionRequest {
  version: typeof FILE_ACTION_PROTOCOL_VERSION;
  requestId: string;
  action: FileActionName;
  provider: string;
  configName: string;
  items: FileActionItem[];
}

export interface FileActionRootRegistration {
  rootId: string;
  provider: string;
  configName: string;
  localPath: string;
  ignoreSymlinks: boolean;
}

export type DropboxAccountRole = "personal" | "work";

type RegisterFileActionRoot = (registration: FileActionRootRegistration) => Promise<void>;
type UnregisterFileActionRoot = (rootId: string) => Promise<void>;

export class FileActionRootCoordinator {
  private registeredRootId: string | null = null;
  private update: Promise<void> = Promise.resolve();

  public constructor(
    private readonly registerRoot: RegisterFileActionRoot,
    private readonly unregisterRoot: UnregisterFileActionRoot,
  ) {}

  public sync(registration: FileActionRootRegistration | null): Promise<void> {
    const update = this.update
      .catch(() => undefined)
      .then(() => this.apply(registration));
    this.update = update;
    return update;
  }

  private async apply(registration: FileActionRootRegistration | null): Promise<void> {
    if (!registration) {
      if (this.registeredRootId) {
        await this.unregisterRoot(this.registeredRootId);
        this.registeredRootId = null;
      }
      return;
    }

    if (this.registeredRootId && this.registeredRootId !== registration.rootId) {
      await this.unregisterRoot(this.registeredRootId);
      this.registeredRootId = null;
    }
    await this.registerRoot(registration);
    this.registeredRootId = registration.rootId;
  }
}

export type StopSyncPlan =
  | { kind: "apply"; mode: SelectiveSyncMode; paths: string[] }
  | { kind: "choose"; reason: string }
  | { kind: "unchanged" };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTIONS = new Set<FileActionName>([
  "share",
  "copy_link",
  "view_on_dropbox",
  "stop_syncing",
  "choose_folders",
]);

export function parseFileActionRequest(value: unknown): FileActionRequest {
  const raw = record(value, "File action");
  requireExactKeys(raw, [
    "version",
    "requestId",
    "action",
    "provider",
    "configName",
    "items",
  ]);
  if (raw.version !== FILE_ACTION_PROTOCOL_VERSION) {
    throw new TypeError("The file-action version is not valid");
  }
  const requestId = requiredString(raw.requestId, "request ID");
  if (!UUID_PATTERN.test(requestId)) throw new TypeError("The file-action request ID is not valid");
  const action = requiredString(raw.action, "action");
  if (!ACTIONS.has(action as FileActionName)) {
    throw new TypeError("The file action is not supported");
  }
  const provider = requiredString(raw.provider, "provider");
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(provider)) {
    throw new TypeError("The file-action provider is not valid");
  }
  const configName = requiredString(raw.configName, "configuration name");
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(configName)) {
    throw new TypeError("The file-action configuration name is not valid");
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > 100) {
    throw new TypeError("A file action must contain 1 to 100 items");
  }

  const seen = new Set<string>();
  const items = raw.items.map((value, index) => {
    const item = record(value, `File-action item ${index + 1}`);
    requireExactKeys(item, ["localPath", "providerPath", "isDirectory"]);
    const localPath = requiredString(item.localPath, "local path", 32_768);
    const providerPath = requiredString(item.providerPath, "provider path");
    if (typeof item.isDirectory !== "boolean") {
      throw new TypeError("A file-action item type is not valid");
    }
    if (!isAbsoluteLocalPath(localPath) || hasControlCharacter(localPath)) {
      throw new TypeError("A file-action local path is not valid");
    }
    if (!validProviderPath(providerPath)) {
      throw new TypeError("A file-action provider path is not valid");
    }
    const identity = providerPath.toLocaleLowerCase("en-US");
    if (seen.has(identity)) throw new TypeError("A file action contains duplicate items");
    seen.add(identity);
    return { localPath, providerPath, isDirectory: item.isDirectory };
  });

  if (action === "view_on_dropbox" && (provider !== "dropbox" || items.length !== 1)) {
    throw new TypeError("View on Dropbox requires one Dropbox item");
  }

  return {
    version: FILE_ACTION_PROTOCOL_VERSION,
    requestId,
    action: action as FileActionName,
    provider,
    configName,
    items,
  };
}

export function usableDirectLink(
  links: readonly SharedLink[],
  providerPath: string,
  now = Date.now(),
): SharedLink | null {
  const target = normaliseProviderPath(providerPath);
  return (
    links.find((link) => {
      if (normaliseProviderPath(link.path_lower) !== target) return false;
      if (!link.expires) return true;
      const expiry = Date.parse(link.expires);
      return Number.isFinite(expiry) && expiry > now;
    }) ?? null
  );
}

export function linkText(links: readonly SharedLink[]): string {
  return links.map((link) => link.url).join("\n");
}

export function actionItemName(item: FileActionItem): string {
  const parts = item.localPath.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || item.providerPath;
}

export function dropboxAccountRole(accountType: string): DropboxAccountRole {
  if (accountType === "business") return "work";
  if (accountType === "basic" || accountType === "pro") return "personal";
  throw new TypeError("The Dropbox account role is not available");
}

export function dropboxViewUrl(
  providerPath: string,
  isDirectory: boolean,
  role: DropboxAccountRole,
): string {
  if (providerPath === "/") return `https://www.dropbox.com/home?role=${role}`;
  const location = isDirectory ? "home" : "preview";
  const encodedPath = providerPath
    .slice(1)
    .split("/")
    .map(encodePathComponent)
    .join("/");
  return `https://www.dropbox.com/${location}/${encodedPath}?role=${role}`;
}

export function stopSyncPlan(
  mode: SelectiveSyncMode,
  selectedPaths: readonly string[],
  targets: readonly string[],
  statuses: ReadonlyMap<string, SelectiveSyncStatus> = new Map(),
): StopSyncPlan {
  const canonicalTargets = canonicalSelectionPaths(targets);
  const activeTargets = canonicalTargets.filter(
    (path) => statuses.get(normaliseProviderPath(path)) !== "excluded",
  );
  if (activeTargets.length === 0) return { kind: "unchanged" };
  if (activeTargets.includes("/")) {
    return {
      kind: "choose",
      reason: "Use Choose folders to change sync for the Dropbox root.",
    };
  }
  if (
    mode === "include" &&
    activeTargets.some((path) => selectionIsInherited(path, selectedPaths))
  ) {
    return {
      kind: "choose",
      reason: "This item syncs through a selected parent. Choose folders to keep its siblings unchanged.",
    };
  }

  let nextPaths = canonicalSelectionPaths(selectedPaths);
  for (const path of activeTargets) {
    nextPaths = setPathSync(mode, nextPaths, path, false);
  }
  if (samePaths(nextPaths, selectedPaths)) return { kind: "unchanged" };
  return { kind: "apply", mode, paths: nextPaths };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireExactKeys(raw: Record<string, unknown>, expected: readonly string[]): void {
  const keys = Object.keys(raw).sort();
  const wanted = [...expected].sort();
  if (keys.length !== wanted.length || keys.some((key, index) => key !== wanted[index])) {
    throw new TypeError("The file action contains unexpected fields");
  }
}

function requiredString(value: unknown, label: string, maximumLength = 4096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximumLength) {
    throw new TypeError(`The file-action ${label} is not valid`);
  }
  return value;
}

function isAbsoluteLocalPath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => character < " " || character === "\u007f");
}

function encodePathComponent(component: string): string {
  return encodeURIComponent(component).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function validProviderPath(path: string): boolean {
  if (path === "/") return true;
  if (!path.startsWith("/") || path.endsWith("/") || path.includes("\\")) return false;
  if (hasControlCharacter(path)) return false;
  return path
    .slice(1)
    .split("/")
    .every((part) => part.length > 0 && part !== "." && part !== "..");
}

function normaliseProviderPath(path: string): string {
  return path.toLocaleLowerCase("en-US").replace(/\/+$/, "") || "/";
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  const leftCanonical = canonicalSelectionPaths(left);
  const rightCanonical = canonicalSelectionPaths(right);
  return (
    leftCanonical.length === rightCanonical.length &&
    leftCanonical.every((path, index) => path === rightCanonical[index])
  );
}
