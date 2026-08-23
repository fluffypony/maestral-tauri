export const RPC_PROTOCOL_VERSION = 1 as const;
export const MINIMUM_DAEMON_VERSION = "1.9.7";

const REQUIRED_METHODS = [
  "get_app_snapshot",
  "wait_for_sync_events",
  "status_change_longpoll",
  "set_provider",
  "configure_encryption",
  "disable_encryption",
  "initialise_encrypted_vault",
  "attach_encrypted_vault",
  "unlock_encrypted_vault",
  "lock_encrypted_vault",
  "get_auth_url",
  "link",
  "set_sync_mode",
  "create_dropbox_directory",
  "list_folder",
  "set_selective_sync",
  "selective_sync_status",
  "list_shared_links",
  "create_shared_link",
  "start_sync",
  "stop_sync",
  "unlink",
  "clear_fatal_errors",
  "shutdown_daemon",
] as const;

const REQUIRED_READABLE_PROPERTIES = [
  "selective_sync_mode",
  "selective_sync_paths",
  "ignore_symlinks",
  "encryption_enabled",
  "encryption_vault_ready",
  "encryption_vault_open",
  "encryption_vault_path",
  "encryption_cache_path",
] as const;

const REQUIRED_WRITABLE_PROPERTIES = [
  "notification_snooze",
  "notification_level",
  "bandwidth_limit_down",
  "bandwidth_limit_up",
  "ignore_symlinks",
] as const;

export type ConnectionState = "connecting" | "connected" | "disconnected";
export type SetupPhase = "link" | "encryption" | "folder" | "selective_sync" | "complete";
export type StorageProvider = "dropbox" | "google_drive";
export type SyncMode = "mirror" | "virtual";
export type SyncDirection = "up" | "down";
export type SelectiveSyncMode = "exclude" | "include";
export type SelectiveSyncStatus = "included" | "partially included" | "excluded";
export type LinkAudience = "public" | "team" | "no_one" | "other";
export type LinkAccessLevel = "viewer" | "editor" | "other";

export interface Handshake {
  protocol_version: typeof RPC_PROTOCOL_VERSION;
  daemon_version: string;
  methods: string[];
  properties: {
    read: string[];
    write: string[];
  };
}

export interface AccountSummary {
  display_name: string;
  email: string;
  type: string;
}

export interface SpaceUsage {
  used: number;
  allocated: number;
}

export interface VirtualFileSummary {
  backend: string;
  supported: boolean;
  running: boolean;
  connected: boolean;
  items: number;
  pinned: number;
  error: string;
}

export interface SyncEvent {
  id: number | null;
  dbx_path: string;
  local_path: string;
  direction: SyncDirection;
  item_type: string;
  change_type: string;
  status: string;
  size: number;
  completed: number;
  sync_time: number;
  change_time: number | null;
}

export interface SyncIssue {
  error_type: string;
  title: string;
  message: string;
  dbx_path: string | null;
  local_path: string | null;
  fatal: boolean;
}

export interface AppSnapshot {
  config_name: string;
  version: string;
  provider: StorageProvider;
  encryption_enabled: boolean;
  encryption_vault_ready: boolean;
  encryption_vault_open: boolean;
  encryption_vault_path: string;
  encryption_cache_path: string;
  status: string;
  pending_link: boolean;
  pending_dropbox_folder: boolean;
  pending_first_download: boolean;
  paused: boolean;
  running: boolean;
  connected: boolean;
  account: AccountSummary | null;
  space_usage: SpaceUsage | null;
  dropbox_path: string;
  sync_mode: SyncMode;
  virtual_files: VirtualFileSummary;
  selective_sync_mode: SelectiveSyncMode;
  selective_sync_paths: string[];
  ignore_symlinks: boolean;
  notification_snooze: number;
  notification_level: number;
  bandwidth_limit_down: number;
  bandwidth_limit_up: number;
  activity: SyncEvent[];
  sync_errors: SyncIssue[];
  fatal_errors: SyncIssue[];
  setup_phase: SetupPhase;
}

export interface SyncEventPage {
  cursor: number;
  events: SyncEvent[];
}

export interface RemoteFolder {
  id: string;
  name: string;
  path_display: string;
  path_lower: string;
}

export interface SharedLink {
  url: string;
  name: string;
  path_lower: string;
  expires: string | null;
  audience: LinkAudience;
  access_level: LinkAccessLevel;
}

export interface TrayUpdate {
  configName: string;
  status: string;
  account: string | null;
  usage: string | null;
  recentChanges: string[];
  paused: boolean;
  daemonAvailable: boolean;
  canOpenFolder: boolean;
  notificationsSnoozed: boolean;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown, label: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as JsonObject;
}

function unwrapTaggedValue(value: unknown, label: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;

  const raw = value as JsonObject;
  const tag = typeof raw.__maestral_type__ === "string"
    ? raw.__maestral_type__.toLowerCase().split(".").pop()
    : null;

  if (!tag) return raw;
  if (tag === "set" || tag === "frozenset" || tag === "tuple") {
    if (!Array.isArray(raw.items)) throw new TypeError(`${label} items must be an array`);
    return raw.items;
  }
  if (raw.fields != null) return object(raw.fields, `${label} fields`);
  return raw;
}

function taggedObject(value: unknown, label: string): JsonObject {
  return object(unwrapTaggedValue(value, label), label);
}

function string(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function number(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function boolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function enumValue(value: unknown, fallback: string): string {
  if (typeof value === "string") return value.toLowerCase();
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const item = value as JsonObject;
    return string(item.value, fallback).toLowerCase();
  }
  return fallback;
}

function taggedScalar(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return (value as JsonObject).value;
}

function array(value: unknown): unknown[] {
  const unwrapped = unwrapTaggedValue(value, "Collection");
  return Array.isArray(unwrapped) ? unwrapped : [];
}

export function parseHandshake(value: unknown): Handshake {
  const raw = object(value, "Handshake");
  const protocolVersion = number(raw.protocol_version, -1);
  if (protocolVersion !== RPC_PROTOCOL_VERSION) {
    throw new TypeError(
      `This app needs daemon protocol ${RPC_PROTOCOL_VERSION}, but the daemon reported ${protocolVersion}`,
    );
  }

  const properties = object(raw.properties ?? {}, "Handshake properties");
  const daemonVersion = string(raw.daemon_version);
  const methods = array(raw.methods).filter((item): item is string => typeof item === "string");
  const readable = array(properties.read).filter(
    (item): item is string => typeof item === "string",
  );
  const writable = array(properties.write).filter(
    (item): item is string => typeof item === "string",
  );
  if (!isMinimumVersion(daemonVersion, MINIMUM_DAEMON_VERSION)) {
    throw new TypeError(
      `This app needs Maestral ${MINIMUM_DAEMON_VERSION} or newer, but the daemon reported ${daemonVersion || "no version"}`,
    );
  }
  requireCapabilities(methods, REQUIRED_METHODS, "methods");
  requireCapabilities(readable, REQUIRED_READABLE_PROPERTIES, "readable properties");
  requireCapabilities(writable, REQUIRED_WRITABLE_PROPERTIES, "writable properties");

  return {
    protocol_version: RPC_PROTOCOL_VERSION,
    daemon_version: daemonVersion,
    methods,
    properties: {
      read: readable,
      write: writable,
    },
  };
}

function selectiveSyncMode(value: unknown): SelectiveSyncMode {
  if (value === "exclude" || value === "include") return value;
  throw new TypeError("The selective-sync mode is not valid");
}

function storageProvider(value: unknown): StorageProvider {
  if (value === "dropbox" || value === "google_drive") return value;
  throw new TypeError("The storage provider is not valid");
}

function syncMode(value: unknown): SyncMode {
  if (value === undefined || value === "mirror") return "mirror";
  if (value === "virtual") return "virtual";
  throw new TypeError("The sync mode is not valid");
}

export function parseSelectiveSyncStatus(value: unknown): SelectiveSyncStatus {
  if (value === "included" || value === "partially included" || value === "excluded") {
    return value;
  }
  throw new TypeError("The selective-sync status is not valid");
}

function isMinimumVersion(actual: string, minimum: string): boolean {
  const actualParts = /^([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(actual);
  const minimumParts = /^([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(minimum);
  if (!actualParts || !minimumParts) return false;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(actualParts[index]) - Number(minimumParts[index]);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

function requireCapabilities(
  actual: string[],
  required: readonly string[],
  label: string,
): void {
  const available = new Set(actual);
  const missing = required.filter((name) => !available.has(name));
  if (missing.length > 0) {
    throw new TypeError(`The daemon is missing required ${label}: ${missing.join(", ")}`);
  }
}

export function parseSyncEvent(value: unknown): SyncEvent {
  const raw = taggedObject(value, "Sync event");
  const direction = enumValue(raw.direction, "down");
  return {
    id: typeof raw.id === "number" ? raw.id : null,
    dbx_path: string(raw.dbx_path, "/"),
    local_path: string(raw.local_path),
    direction: direction === "up" ? "up" : "down",
    item_type: enumValue(raw.item_type, "file"),
    change_type: enumValue(raw.change_type, "modified"),
    status: enumValue(raw.status, "done"),
    size: number(raw.size),
    completed: number(raw.completed),
    sync_time: number(raw.sync_time),
    change_time: typeof raw.change_time === "number" ? raw.change_time : null,
  };
}

function parseIssue(value: unknown, fatal: boolean): SyncIssue {
  const tagged = object(value, "Sync issue");
  const raw = taggedObject(value, "Sync issue");
  const qualifiedType = string(tagged.class, string(raw.type));
  return {
    error_type: qualifiedType.split(".").at(-1) ?? "",
    title: string(raw.title, fatal ? "Maestral stopped" : "Could not sync an item"),
    message: string(raw.message),
    dbx_path: typeof raw.dbx_path === "string" ? raw.dbx_path : null,
    local_path: typeof raw.local_path === "string" ? raw.local_path : null,
    fatal,
  };
}

export function parseSnapshot(value: unknown): AppSnapshot {
  const raw = object(value, "App snapshot");
  const accountRaw = raw.account == null ? null : taggedObject(raw.account, "Account");
  const usageRaw = raw.space_usage == null ? null : taggedObject(raw.space_usage, "Space usage");
  const pendingLink = boolean(raw.pending_link);
  const pendingFolder = boolean(raw.pending_dropbox_folder);
  const pendingDownload = boolean(raw.pending_first_download);
  const encryptionEnabled = boolean(raw.encryption_enabled);
  const encryptionVaultReady = boolean(raw.encryption_vault_ready);
  const virtualRaw = object(raw.virtual_files ?? {}, "Virtual files");
  const setupPhase: SetupPhase = pendingLink
    ? "link"
    : encryptionEnabled && !encryptionVaultReady
      ? "encryption"
      : pendingFolder
        ? "folder"
        : pendingDownload
          ? "selective_sync"
          : "complete";

  return {
    config_name: string(raw.config_name, "maestral"),
    version: string(raw.version),
    provider: storageProvider(raw.provider),
    encryption_enabled: encryptionEnabled,
    encryption_vault_ready: encryptionVaultReady,
    encryption_vault_open: boolean(raw.encryption_vault_open),
    encryption_vault_path: string(raw.encryption_vault_path),
    encryption_cache_path: string(raw.encryption_cache_path),
    status: string(raw.status, "Disconnected"),
    pending_link: pendingLink,
    pending_dropbox_folder: pendingFolder,
    pending_first_download: pendingDownload,
    paused: boolean(raw.paused),
    running: boolean(raw.running),
    connected: boolean(raw.connected),
    account: accountRaw
      ? {
          display_name: string(accountRaw.display_name),
          email: string(accountRaw.email),
          type: string(accountRaw.type),
        }
      : null,
    space_usage: usageRaw
      ? {
          used: number(usageRaw.used),
          allocated: number(usageRaw.allocated),
        }
      : null,
    dropbox_path: string(raw.dropbox_path),
    sync_mode: syncMode(raw.sync_mode),
    virtual_files: {
      backend: string(virtualRaw.backend, "unsupported"),
      supported: boolean(virtualRaw.supported),
      running: boolean(virtualRaw.running),
      connected: boolean(virtualRaw.connected),
      items: number(virtualRaw.items),
      pinned: number(virtualRaw.pinned),
      error: string(virtualRaw.error),
    },
    selective_sync_mode: selectiveSyncMode(raw.selective_sync_mode),
    selective_sync_paths: array(raw.selective_sync_paths).filter(
      (item): item is string => typeof item === "string",
    ),
    ignore_symlinks: boolean(raw.ignore_symlinks),
    notification_snooze: number(raw.notification_snooze),
    notification_level: number(raw.notification_level, 15),
    bandwidth_limit_down: number(raw.bandwidth_limit_down),
    bandwidth_limit_up: number(raw.bandwidth_limit_up),
    activity: array(raw.activity).map(parseSyncEvent),
    sync_errors: array(raw.sync_errors).map((item) => parseIssue(item, false)),
    fatal_errors: array(raw.fatal_errors).map((item) => parseIssue(item, true)),
    setup_phase: setupPhase,
  };
}

export function parseSyncEventPage(value: unknown): SyncEventPage {
  const raw = object(value, "Sync event page");
  const cursor = number(raw.cursor, -1);
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new TypeError("The sync event cursor is not valid");
  }
  return {
    cursor,
    events: array(raw.events).map(parseSyncEvent),
  };
}

export function parseRemoteFolders(value: unknown): RemoteFolder[] {
  return array(value)
    .map((entry) => {
      const tagged = object(entry, "Folder metadata");
      return { tagged, fields: taggedObject(tagged, "Folder metadata") };
    })
    .filter((entry) => {
      const type = enumValue(
        entry.fields[".tag"] ?? entry.fields.tag ?? entry.tagged.class ?? entry.tagged.__maestral_type__,
        "",
      );
      return type === "folder" || type.endsWith("foldermetadata");
    })
    .map(({ fields }) => ({
      id: string(fields.id, string(fields.path_lower)),
      name: string(fields.name),
      path_display: string(fields.path_display),
      path_lower: string(fields.path_lower).toLowerCase(),
    }));
}

export function parseSharedLink(value: unknown): SharedLink {
  const raw = taggedObject(value, "Shared link");
  const permissions = taggedObject(raw.link_permissions, "Shared link permissions");
  const url = string(raw.url);
  const path = string(raw.path_lower).toLowerCase();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new TypeError("The shared-link URL is not valid");
  }
  if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password) {
    throw new TypeError("The shared-link URL must use HTTPS");
  }
  if (!validDropboxPath(path)) throw new TypeError("The shared-link path is not valid");

  const audienceValue = enumValue(permissions.effective_audience, "other");
  const accessValue = enumValue(permissions.link_access_level, "other");
  const audience: LinkAudience =
    audienceValue === "public" ||
    audienceValue === "team" ||
    audienceValue === "no_one"
      ? audienceValue
      : "other";
  const accessLevel: LinkAccessLevel =
    accessValue === "viewer" || accessValue === "editor" ? accessValue : "other";
  const expiresValue = taggedScalar(raw.expires);

  return {
    url: parsedUrl.toString(),
    name: string(raw.name),
    path_lower: path,
    expires: typeof expiresValue === "string" ? expiresValue : null,
    audience,
    access_level: accessLevel,
  };
}

export function parseSharedLinks(value: unknown): SharedLink[] {
  return array(value).map(parseSharedLink);
}

function validDropboxPath(path: string): boolean {
  if (path === "/") return true;
  if (!path.startsWith("/") || path.endsWith("/") || path.includes("\\")) return false;
  if ([...path].some((character) => character < " " || character === "\u007f")) return false;
  return path
    .slice(1)
    .split("/")
    .every((part) => part.length > 0 && part !== "." && part !== "..");
}
