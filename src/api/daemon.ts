import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  parseHandshake,
  parseRemoteFolders,
  parseSelectiveSyncStatus,
  parseSnapshot,
  parseSyncEventPage,
  type AppSnapshot,
  type Handshake,
  type RemoteFolder,
  type SelectiveSyncMode,
  type SelectiveSyncStatus,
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
  getAuthUrl(): Promise<string>;
  link(code: string, allowPlaintextKeyring: boolean): Promise<number>;
  createDropboxDirectory(path: string): Promise<void>;
  listFolders(path: string): Promise<RemoteFolder[]>;
  setSelectiveSync(mode: SelectiveSyncMode, paths: readonly string[]): Promise<void>;
  selectiveSyncStatus(path: string): Promise<SelectiveSyncStatus>;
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

  public async getAuthUrl(): Promise<string> {
    const result = await this.call("get_auth_url");
    if (typeof result !== "string") throw new TypeError("The auth URL is not valid");
    return result;
  }

  public async link(code: string, allowPlaintextKeyring: boolean): Promise<number> {
    const result = await this.call("link", {
      code,
      allow_plaintext_keyring: allowPlaintextKeyring,
    });
    if (typeof result !== "number") throw new TypeError("The link result is not valid");
    return result;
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
