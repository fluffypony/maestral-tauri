import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  parseHandshake,
  parseRemoteFolders,
  parseSharedLink,
  parseSharedLinks,
  parseSelectiveSyncStatus,
  parseSnapshot,
  parseSyncEventPage,
  type AppSnapshot,
  type Handshake,
  type RemoteFolder,
  type SelectiveSyncMode,
  type SelectiveSyncStatus,
  type SharedLink,
  type StorageProvider,
  type SyncMode,
  type SyncEventPage,
  type TrayUpdate,
} from "./contracts";

export interface DaemonApi {
  readonly configName: string;
  ensureRunning(): Promise<void>;
  handshake(): Promise<Handshake>;
  snapshot(): Promise<AppSnapshot>;
  waitForStatus(timeout?: number): Promise<boolean>;
  waitForEvents(cursor: number | null, timeout?: number): Promise<SyncEventPage>;
  setProvider(provider: StorageProvider): Promise<void>;
  configureEncryption(remotePath: string, cachePath?: string): Promise<void>;
  disableEncryption(): Promise<void>;
  initialiseEncryptedVault(password: string): Promise<void>;
  attachEncryptedVault(password: string): Promise<void>;
  unlockEncryptedVault(): Promise<void>;
  lockEncryptedVault(): Promise<void>;
  getAuthUrl(): Promise<string>;
  link(code: string | null, allowPlaintextKeyring: boolean): Promise<number>;
  setSyncMode(mode: SyncMode): Promise<void>;
  createDropboxDirectory(path: string): Promise<void>;
  listFolders(path: string): Promise<RemoteFolder[]>;
  setSelectiveSync(mode: SelectiveSyncMode, paths: readonly string[]): Promise<void>;
  selectiveSyncStatus(path: string): Promise<SelectiveSyncStatus>;
  listDirectSharedLinks(path: string): Promise<SharedLink[]>;
  createPublicSharedLink(path: string): Promise<SharedLink>;
  startSync(): Promise<void>;
  stopSync(): Promise<void>;
  unlink(): Promise<void>;
  setProperty(name: WritableProperty, value: unknown): Promise<void>;
  clearFatalErrors(): Promise<void>;
  updateTray(update: TrayUpdate): Promise<void>;
}

export type WritableProperty =
  | "notification_snooze"
  | "notification_level"
  | "bandwidth_limit_down"
  | "bandwidth_limit_up"
  | "ignore_symlinks";

export function directSharedLinkParams(path: string): Record<string, unknown> {
  return { dbx_path: path, direct_only: true };
}

export function publicSharedLinkParams(path: string): Record<string, unknown> {
  return {
    dbx_path: path,
    visibility: {
      __maestral_type__: "enum",
      class: "maestral.core.LinkAudience",
      value: "public",
    },
    access_level: {
      __maestral_type__: "enum",
      class: "maestral.core.LinkAccessLevel",
      value: "viewer",
    },
    allow_download: null,
    password: null,
    expires: null,
  };
}

export function linkParams(
  code: string | null,
  allowPlaintextKeyring: boolean,
): Record<string, unknown> {
  return code === null
    ? { allow_plaintext_keyring: allowPlaintextKeyring }
    : { code, allow_plaintext_keyring: allowPlaintextKeyring };
}

export function configureEncryptionParams(
  remotePath: string,
  cachePath?: string,
): Record<string, unknown> {
  return cachePath === undefined
    ? { remote_path: remotePath }
    : { remote_path: remotePath, cache_path: cachePath };
}

export function vaultPasswordParams(password: string): Record<string, unknown> {
  return { password };
}

export class TauriDaemonApi implements DaemonApi {
  public readonly configName: string;

  public constructor(configName = "maestral") {
    this.configName = configName;
  }

  public async ensureRunning(): Promise<void> {
    if (!isTauri()) {
      throw new Error("The daemon connection is available only in the desktop app");
    }
    await invoke("ensure_daemon", { configName: this.configName });
  }

  public async handshake(): Promise<Handshake> {
    return parseHandshake(await this.call("rpc.handshake"));
  }

  public async snapshot(): Promise<AppSnapshot> {
    return parseSnapshot(await this.call("get_app_snapshot"));
  }

  public async waitForStatus(timeout = 30): Promise<boolean> {
    return Boolean(await this.call("status_change_longpoll", { timeout }));
  }

  public async waitForEvents(cursor: number | null, timeout = 30): Promise<SyncEventPage> {
    return parseSyncEventPage(
      await this.call("wait_for_sync_events", { cursor, timeout }),
    );
  }

  public async setProvider(provider: StorageProvider): Promise<void> {
    await this.call("set_provider", { provider });
  }

  public async configureEncryption(remotePath: string, cachePath?: string): Promise<void> {
    await this.call("configure_encryption", configureEncryptionParams(remotePath, cachePath));
  }

  public async disableEncryption(): Promise<void> {
    await this.call("disable_encryption");
  }

  public async initialiseEncryptedVault(password: string): Promise<void> {
    await this.call("initialise_encrypted_vault", vaultPasswordParams(password));
  }

  public async attachEncryptedVault(password: string): Promise<void> {
    await this.call("attach_encrypted_vault", vaultPasswordParams(password));
  }

  public async unlockEncryptedVault(): Promise<void> {
    await this.call("unlock_encrypted_vault");
  }

  public async lockEncryptedVault(): Promise<void> {
    await this.call("lock_encrypted_vault");
  }

  public async getAuthUrl(): Promise<string> {
    const result = await this.call("get_auth_url");
    if (typeof result !== "string") throw new TypeError("The auth URL is not valid");
    return result;
  }

  public async link(code: string | null, allowPlaintextKeyring: boolean): Promise<number> {
    const result = await this.call("link", linkParams(code, allowPlaintextKeyring));
    if (typeof result !== "number") throw new TypeError("The link result is not valid");
    return result;
  }

  public async setSyncMode(mode: SyncMode): Promise<void> {
    await this.call("set_sync_mode", { mode });
  }

  public async createDropboxDirectory(path: string): Promise<void> {
    await this.call("create_dropbox_directory", { path });
  }

  public async listFolders(path: string): Promise<RemoteFolder[]> {
    return parseRemoteFolders(
      await this.call("list_folder", { dbx_path: path, recursive: false }),
    );
  }

  public async setSelectiveSync(
    mode: SelectiveSyncMode,
    paths: readonly string[],
  ): Promise<void> {
    await this.call("set_selective_sync", { mode, dbx_paths: [...paths] });
  }

  public async selectiveSyncStatus(path: string): Promise<SelectiveSyncStatus> {
    return parseSelectiveSyncStatus(
      await this.call("selective_sync_status", { dbx_path: path }),
    );
  }

  public async listDirectSharedLinks(path: string): Promise<SharedLink[]> {
    return parseSharedLinks(
      await this.call("list_shared_links", directSharedLinkParams(path)),
    );
  }

  public async createPublicSharedLink(path: string): Promise<SharedLink> {
    return parseSharedLink(
      await this.call("create_shared_link", publicSharedLinkParams(path)),
    );
  }

  public async startSync(): Promise<void> {
    await this.call("start_sync");
  }

  public async stopSync(): Promise<void> {
    await this.call("stop_sync");
  }

  public async unlink(): Promise<void> {
    await this.call("unlink");
  }

  public async setProperty(name: WritableProperty, value: unknown): Promise<void> {
    await this.call("rpc.set", { name, value });
  }

  public async clearFatalErrors(): Promise<void> {
    await this.call("clear_fatal_errors");
  }

  public async updateTray(update: TrayUpdate): Promise<void> {
    if (isTauri()) await invoke("update_tray", { update });
  }

  private async call(method: string, params?: unknown): Promise<unknown> {
    return invoke("daemon_call", {
      request: {
        configName: this.configName,
        method,
        params,
      },
    });
  }
}
