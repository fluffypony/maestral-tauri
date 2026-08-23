import type {
  AppSnapshot,
  Handshake,
  RemoteFolder,
  SelectiveSyncMode,
  SelectiveSyncStatus,
  SharedLink,
  StorageProvider,
  SyncMode,
  SyncEventPage,
  TrayUpdate,
} from "./contracts";
import {
  directSharedLinkParams,
  configureEncryptionParams,
  linkParams,
  publicSharedLinkParams,
  vaultPasswordParams,
  type DaemonApi,
  type WritableProperty,
} from "./daemon";

const now = Date.now() / 1000;
type MockSetupPhase = "link" | "encryption" | "folder" | "selective_sync" | "complete";

export class MockDaemonApi implements DaemonApi {
  public readonly configName = "maestral";
  public readonly calls: Array<{ method: string; params: unknown }> = [];
  private cursor = 4;
  private readonly sharedLinks = new Map<string, SharedLink[]>([
    [
      "/notes/meeting.txt",
      [mockSharedLink("/Notes/meeting.txt", "https://www.dropbox.com/scl/fi/mock/meeting.txt")],
    ],
  ]);
  private data: AppSnapshot = {
    config_name: "maestral",
    version: "2.0.0-dev",
    provider: "dropbox",
    encryption_enabled: false,
    encryption_vault_ready: false,
    encryption_vault_open: false,
    encryption_vault_path: "",
    encryption_cache_path: "",
    status: "Up to date",
    pending_link: false,
    pending_dropbox_folder: false,
    pending_first_download: false,
    paused: false,
    running: true,
    connected: true,
    account: {
      display_name: "Avery Morgan",
      email: "avery@example.com",
      type: "basic",
    },
    space_usage: { used: 8_420_000_000, allocated: 20_000_000_000 },
    dropbox_path: "/Users/avery/Dropbox (Maestral)",
    sync_mode: "mirror",
    virtual_files: {
      backend: "macos-file-provider",
      supported: true,
      running: false,
      connected: false,
      items: 0,
      pinned: 0,
      error: "",
    },
    selective_sync_mode: "exclude",
    selective_sync_paths: ["/photos/raw", "/archive"],
    ignore_symlinks: false,
    notification_snooze: 0,
    notification_level: 15,
    bandwidth_limit_down: 0,
    bandwidth_limit_up: 5_000_000,
    activity: [
      {
        id: 4,
        dbx_path: "/Projects/Website/brief.pdf",
        local_path: "/Users/avery/Dropbox (Maestral)/Projects/Website/brief.pdf",
        direction: "down",
        item_type: "file",
        change_type: "modified",
        status: "done",
        size: 2_800_000,
        completed: 2_800_000,
        sync_time: now - 74,
        change_time: now - 90,
      },
      {
        id: 3,
        dbx_path: "/Notes/meeting.txt",
        local_path: "/Users/avery/Dropbox (Maestral)/Notes/meeting.txt",
        direction: "up",
        item_type: "file",
        change_type: "modified",
        status: "done",
        size: 18_300,
        completed: 18_300,
        sync_time: now - 620,
        change_time: now - 640,
      },
      {
        id: 2,
        dbx_path: "/Photos/Trip cover.jpg",
        local_path: "/Users/avery/Dropbox (Maestral)/Photos/Trip cover.jpg",
        direction: "down",
        item_type: "file",
        change_type: "added",
        status: "done",
        size: 4_900_000,
        completed: 4_900_000,
        sync_time: now - 7_400,
        change_time: now - 7_500,
      },
    ],
    sync_errors: [],
    fatal_errors: [],
    setup_phase: "complete",
  };

  public constructor(
    setupPhase: MockSetupPhase = "complete",
    syncing = false,
    missingRoot = false,
    provider: StorageProvider = "dropbox",
    encrypted = false,
    smartSyncSupported = true,
  ) {
    const encryptionEnabled = encrypted || setupPhase === "encryption";
    this.data.provider = provider;
    this.data.encryption_enabled = encryptionEnabled;
    this.data.encryption_vault_ready =
      encryptionEnabled && setupPhase !== "link" && setupPhase !== "encryption";
    this.data.encryption_vault_open = this.data.encryption_vault_ready;
    this.data.encryption_vault_path = encryptionEnabled ? "/Maestral Vault" : "";
    this.data.encryption_cache_path = encryptionEnabled
      ? "/Users/avery/Library/Application Support/maestral/maestral.cryptomator"
      : "";
    this.data.virtual_files.backend = smartSyncSupported
      ? "macos-file-provider"
      : "unsupported";
    this.data.virtual_files.supported = smartSyncSupported;
    this.data.setup_phase = setupPhase;
    this.data.pending_link = setupPhase === "link";
    this.data.pending_dropbox_folder = setupPhase === "folder" || setupPhase === "encryption";
    this.data.pending_first_download = setupPhase === "selective_sync";
    if (setupPhase === "link") this.data.account = null;
    if (syncing && setupPhase === "complete") {
      this.data.status = "Syncing";
      this.data.activity.unshift({
        id: 5,
        dbx_path: "/Projects/demo-video.mp4",
        local_path: "/Users/avery/Dropbox (Maestral)/Projects/demo-video.mp4",
        direction: "down",
        item_type: "file",
        change_type: "added",
        status: "syncing",
        size: 12_800_000,
        completed: 800_000,
        sync_time: 0,
        change_time: now,
      });
    }
    if (missingRoot && setupPhase === "complete") {
      this.data.status = "Paused";
      this.data.paused = true;
      this.data.running = false;
      this.data.fatal_errors = [
        {
          error_type: "NoDropboxDirError",
          title: "Dropbox folder missing",
          message: "Connect the configured drive, then try again.",
          dbx_path: null,
          local_path: null,
          fatal: true,
        },
      ];
    }
  }

  public async ensureRunning(): Promise<void> {}

  public async handshake(): Promise<Handshake> {
    return {
      protocol_version: 1,
      daemon_version: "2.0.0-dev",
      methods: [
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
      ],
      properties: {
        read: [
          "selective_sync_mode",
          "selective_sync_paths",
          "ignore_symlinks",
          "encryption_enabled",
          "encryption_vault_ready",
          "encryption_vault_open",
          "encryption_vault_path",
          "encryption_cache_path",
        ],
        write: [
          "notification_level",
          "notification_snooze",
          "bandwidth_limit_down",
          "bandwidth_limit_up",
          "ignore_symlinks",
        ],
      },
    };
  }

  public async snapshot(): Promise<AppSnapshot> {
    return structuredClone(this.data);
  }

  public async waitForStatus(): Promise<boolean> {
    await sleep(30_000);
    return false;
  }

  public async waitForEvents(): Promise<SyncEventPage> {
    await sleep(30_000);
    return { cursor: this.cursor, events: [] };
  }

  public async setProvider(provider: StorageProvider): Promise<void> {
    this.calls.push({ method: "set_provider", params: { provider } });
    this.data.provider = provider;
  }

  public async configureEncryption(remotePath: string, cachePath?: string): Promise<void> {
    this.calls.push({
      method: "configure_encryption",
      params: configureEncryptionParams(remotePath, cachePath),
    });
    this.data.encryption_enabled = true;
    this.data.encryption_vault_ready = false;
    this.data.encryption_vault_open = false;
    this.data.encryption_vault_path = remotePath;
    this.data.encryption_cache_path =
      cachePath ?? "/Users/avery/Library/Application Support/maestral/maestral.cryptomator";
  }

  public async disableEncryption(): Promise<void> {
    this.calls.push({ method: "disable_encryption", params: undefined });
    this.data.encryption_enabled = false;
    this.data.encryption_vault_ready = false;
    this.data.encryption_vault_open = false;
    this.data.encryption_vault_path = "";
    this.data.encryption_cache_path = "";
  }

  public async initialiseEncryptedVault(password: string): Promise<void> {
    this.calls.push({
      method: "initialise_encrypted_vault",
      params: vaultPasswordParams(password),
    });
    this.finishVaultSetup();
  }

  public async attachEncryptedVault(password: string): Promise<void> {
    this.calls.push({
      method: "attach_encrypted_vault",
      params: vaultPasswordParams(password),
    });
    this.finishVaultSetup();
  }

  public async unlockEncryptedVault(): Promise<void> {
    this.calls.push({ method: "unlock_encrypted_vault", params: undefined });
    this.data.encryption_vault_open = true;
  }

  public async lockEncryptedVault(): Promise<void> {
    this.calls.push({ method: "lock_encrypted_vault", params: undefined });
    this.data.encryption_vault_open = false;
  }

  public async getAuthUrl(): Promise<string> {
    this.calls.push({ method: "get_auth_url", params: undefined });
    return this.data.provider === "dropbox"
      ? "https://www.dropbox.com/oauth2/authorize"
      : "http://127.0.0.1:53682/authorize/google";
  }

  public async link(code: string | null, allowPlaintextKeyring: boolean): Promise<number> {
    this.calls.push({ method: "link", params: linkParams(code, allowPlaintextKeyring) });
    this.data.pending_link = false;
    this.data.pending_dropbox_folder = true;
    this.data.setup_phase = this.data.encryption_enabled ? "encryption" : "folder";
    return 0;
  }

  public async createDropboxDirectory(path: string): Promise<void> {
    this.data.dropbox_path = path;
    this.data.pending_dropbox_folder = false;
    this.data.pending_first_download = true;
    this.data.setup_phase = "selective_sync";
  }

  public async setSyncMode(mode: SyncMode): Promise<void> {
    this.calls.push({ method: "set_sync_mode", params: { mode } });
    this.data.sync_mode = mode;
  }

  public async listFolders(path: string): Promise<RemoteFolder[]> {
    const names =
      path === "/"
        ? ["Archive", "Notes", "Photos", "Projects", "Shared"]
        : path.toLowerCase() === "/photos"
          ? ["Edited", "Raw", "Trips"]
          : ["Current", "Reference"];
    return names.map((name, index) => ({
      id: `${path}-${index}`,
      name,
      path_display: path === "/" ? `/${name}` : `${path}/${name}`,
      path_lower: (path === "/" ? `/${name}` : `${path}/${name}`).toLowerCase(),
    }));
  }

  public async setSelectiveSync(
    mode: SelectiveSyncMode,
    paths: readonly string[],
  ): Promise<void> {
    this.data.selective_sync_mode = mode;
    this.data.selective_sync_paths = canonicalMockPaths(paths);
  }

  public async selectiveSyncStatus(path: string): Promise<SelectiveSyncStatus> {
    const target = path.toLowerCase();
    const selected = this.data.selective_sync_paths;
    const selectedByAncestor = selected.some(
      (item) => item === target || isMockChild(target, item),
    );
    const selectedDescendant = selected.some((item) => isMockChild(item, target));
    if (this.data.selective_sync_mode === "include") {
      if (selectedByAncestor) return "included";
      return selectedDescendant ? "partially included" : "excluded";
    }
    if (selectedByAncestor) return "excluded";
    return selectedDescendant ? "partially included" : "included";
  }

  public async listDirectSharedLinks(path: string): Promise<SharedLink[]> {
    this.calls.push({
      method: "list_shared_links",
      params: directSharedLinkParams(path),
    });
    return structuredClone(this.sharedLinks.get(normaliseMockPath(path)) ?? []);
  }

  public async createPublicSharedLink(path: string): Promise<SharedLink> {
    this.calls.push({
      method: "create_shared_link",
      params: publicSharedLinkParams(path),
    });
    const link = mockSharedLink(
      path,
      `https://www.dropbox.com/scl/fi/mock${encodeURI(path)}`,
    );
    this.sharedLinks.set(normaliseMockPath(path), [link]);
    return structuredClone(link);
  }

  public async startSync(): Promise<void> {
    this.data.paused = false;
    this.data.running = true;
    this.data.pending_first_download = false;
    this.data.setup_phase = "complete";
    this.data.status = "Up to date";
  }

  public async stopSync(): Promise<void> {
    this.data.paused = true;
    this.data.running = false;
    this.data.status = "Paused";
  }

  public async unlink(): Promise<void> {
    this.data.pending_link = true;
    this.data.setup_phase = "link";
    this.data.account = null;
    this.data.running = false;
  }

  public async setProperty(name: WritableProperty, value: unknown): Promise<void> {
    if (name === "ignore_symlinks") {
      if (typeof value === "boolean") this.data.ignore_symlinks = value;
      return;
    }
    if (typeof value !== "number") return;
    Object.assign(this.data, { [name]: value });
  }

  public async clearFatalErrors(): Promise<void> {
    this.data.fatal_errors = [];
  }

  public async updateTray(_update: TrayUpdate): Promise<void> {}

  private finishVaultSetup(): void {
    this.data.encryption_vault_ready = true;
    this.data.encryption_vault_open = true;
    this.data.setup_phase = "folder";
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

function canonicalMockPaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths.map((path) => path.toLowerCase().replace(/\/+$/, "") || "/"))]
    .sort();
  return unique.filter(
    (path, index) => !unique.some((item, other) => other !== index && isMockChild(path, item)),
  );
}

function isMockChild(path: string, parent: string): boolean {
  return parent === "/" ? path !== "/" && path.startsWith("/") : path.startsWith(`${parent}/`);
}

function normaliseMockPath(path: string): string {
  return path.toLowerCase().replace(/\/+$/, "") || "/";
}

function mockSharedLink(path: string, url: string): SharedLink {
  return {
    url,
    name: path.split("/").at(-1) || "Dropbox",
    path_lower: normaliseMockPath(path),
    expires: null,
    audience: "public",
    access_level: "viewer",
  };
}
