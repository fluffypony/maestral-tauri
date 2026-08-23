import { describe, expect, it } from "vitest";
import {
  parseHandshake,
  parseRemoteFolders,
  parseSelectiveSyncStatus,
  parseSharedLink,
  parseSharedLinks,
  parseSnapshot,
  parseSyncEventPage,
} from "./contracts";

const requiredMethods = [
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
];
const requiredReads = [
  "selective_sync_mode",
  "selective_sync_paths",
  "ignore_symlinks",
  "encryption_enabled",
  "encryption_vault_ready",
  "encryption_vault_open",
  "encryption_vault_path",
  "encryption_cache_path",
];
const requiredWrites = [
  "notification_snooze",
  "notification_level",
  "bandwidth_limit_down",
  "bandwidth_limit_up",
  "ignore_symlinks",
];

function handshake(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol_version: 1,
    daemon_version: "1.9.7.dev0",
    methods: requiredMethods,
    properties: { read: requiredReads, write: requiredWrites },
    ...overrides,
  };
}

describe("daemon contracts", () => {
  it("rejects an incompatible protocol", () => {
    expect(() =>
      parseHandshake({ protocol_version: 2, daemon_version: "2.0", methods: [], properties: {} }),
    ).toThrow(/protocol 1/);
  });

  it("requires the minimum daemon version", () => {
    expect(() => parseHandshake(handshake({ daemon_version: "1.9.6" }))).toThrow(/1\.9\.7/);
    expect(parseHandshake(handshake()).daemon_version).toBe("1.9.7.dev0");
  });

  it("requires every RPC capability used by the app", () => {
    expect(() => parseHandshake(handshake({ methods: requiredMethods.slice(1) }))).toThrow(
      /get_app_snapshot/,
    );
    expect(() =>
      parseHandshake(
        handshake({ properties: { read: requiredReads, write: requiredWrites.slice(1) } }),
      ),
    ).toThrow(/notification_snooze/);
    expect(() =>
      parseHandshake(
        handshake({ properties: { read: requiredReads.slice(1), write: requiredWrites } }),
      ),
    ).toThrow(/selective_sync_mode/);
  });

  it.each(["set_provider", "set_sync_mode", "set_selective_sync", "selective_sync_status"])(
    "requires the %s method",
    (missing) => {
      expect(() =>
        parseHandshake(
          handshake({ methods: requiredMethods.filter((method) => method !== missing) }),
        ),
      ).toThrow(new RegExp(missing));
    },
  );

  it.each([
    "configure_encryption",
    "disable_encryption",
    "initialise_encrypted_vault",
    "attach_encrypted_vault",
    "unlock_encrypted_vault",
    "lock_encrypted_vault",
  ])("requires the %s method", (missing) => {
    expect(() =>
      parseHandshake(
        handshake({ methods: requiredMethods.filter((method) => method !== missing) }),
      ),
    ).toThrow(new RegExp(missing));
  });

  it.each([
    "encryption_enabled",
    "encryption_vault_ready",
    "encryption_vault_open",
    "encryption_vault_path",
    "encryption_cache_path",
  ])("requires the %s readable property", (missing) => {
    expect(() =>
      parseHandshake(
        handshake({
          properties: {
            read: requiredReads.filter((property) => property !== missing),
            write: requiredWrites,
          },
        }),
      ),
    ).toThrow(new RegExp(missing));
  });

  it.each(["list_shared_links", "create_shared_link"])(
    "requires the %s method",
    (missing) => {
      expect(() =>
        parseHandshake(
          handshake({ methods: requiredMethods.filter((method) => method !== missing) }),
        ),
      ).toThrow(new RegExp(missing));
    },
  );

  it("requires the symlink policy capabilities", () => {
    expect(() =>
      parseHandshake(
        handshake({
          properties: {
            read: requiredReads.filter((property) => property !== "ignore_symlinks"),
            write: requiredWrites,
          },
        }),
      ),
    ).toThrow(/ignore_symlinks/);
    expect(() =>
      parseHandshake(
        handshake({
          properties: {
            read: requiredReads,
            write: requiredWrites.filter((property) => property !== "ignore_symlinks"),
          },
        }),
      ),
    ).toThrow(/ignore_symlinks/);
  });

  it("derives the setup phase and normalises tagged enums", () => {
    const snapshot = parseSnapshot({
      config_name: "maestral",
      version: "2.0.0",
      provider: "google_drive",
      encryption_enabled: true,
      encryption_vault_ready: true,
      encryption_vault_open: true,
      encryption_vault_path: "/Maestral Vault",
      encryption_cache_path: "/Users/avery/.cache/maestral-vault",
      status: "Syncing",
      pending_link: false,
      pending_dropbox_folder: false,
      pending_first_download: true,
      account: {
        __maestral_type__: "dataclass",
        class: "AccountInfo",
        fields: {
          display_name: "Avery Morgan",
          email: "avery@example.com",
          type: "other",
        },
      },
      space_usage: { used: 25, allocated: 100 },
      sync_mode: "virtual",
      virtual_files: {
        backend: "macos-file-provider",
        supported: true,
        running: false,
        connected: false,
        items: 12,
        pinned: 3,
        error: "",
      },
      selective_sync_mode: "include",
      selective_sync_paths: {
        __maestral_type__: "set",
        items: ["/Archive", "/Photos/Raw"],
      },
      ignore_symlinks: true,
      activity: [
        {
          __maestral_type__: "model",
          class: "SyncEvent",
          fields: {
            dbx_path: "/Notes.txt",
            direction: { value: "Up" },
            status: { value: "Done" },
          },
        },
      ],
      sync_errors: [
        {
          __maestral_type__: "model",
          class: "SyncErrorEntry",
          fields: { title: "Could not sync", message: "Access denied", dbx_path: "/Notes.txt" },
        },
      ],
      fatal_errors: [
        {
          __maestral_type__: "api_error",
          class: "maestral.exceptions.NoDropboxDirError",
          title: "Dropbox folder missing",
          message: "Connect the configured drive, then try again.",
        },
      ],
    });

    expect(snapshot.setup_phase).toBe("selective_sync");
    expect(snapshot.provider).toBe("google_drive");
    expect(snapshot.encryption_enabled).toBe(true);
    expect(snapshot.encryption_vault_ready).toBe(true);
    expect(snapshot.encryption_vault_open).toBe(true);
    expect(snapshot.encryption_vault_path).toBe("/Maestral Vault");
    expect(snapshot.encryption_cache_path).toBe("/Users/avery/.cache/maestral-vault");
    expect(snapshot.activity[0]?.direction).toBe("up");
    expect(snapshot.activity[0]?.status).toBe("done");
    expect(snapshot.selective_sync_mode).toBe("include");
    expect(snapshot.selective_sync_paths).toEqual(["/Archive", "/Photos/Raw"]);
    expect(snapshot.ignore_symlinks).toBe(true);
    expect(snapshot.account?.email).toBe("avery@example.com");
    expect(snapshot.space_usage).toEqual({ used: 25, allocated: 100 });
    expect(snapshot.sync_mode).toBe("virtual");
    expect(snapshot.virtual_files).toMatchObject({
      backend: "macos-file-provider",
      supported: true,
      items: 12,
      pinned: 3,
    });
    expect(snapshot.sync_errors[0]).toMatchObject({
      error_type: "SyncErrorEntry",
      title: "Could not sync",
      message: "Access denied",
      dbx_path: "/Notes.txt",
    });
    expect(snapshot.fatal_errors[0]).toMatchObject({
      error_type: "NoDropboxDirError",
      title: "Dropbox folder missing",
      fatal: true,
    });
    expect(snapshot.account?.type).toBe("other");
  });

  it("adds the protection phase only after an encrypted account is linked", () => {
    const linked = parseSnapshot({
      provider: "dropbox",
      selective_sync_mode: "exclude",
      pending_link: false,
      pending_dropbox_folder: true,
      encryption_enabled: true,
      encryption_vault_ready: false,
    });
    const unlinked = parseSnapshot({
      provider: "dropbox",
      selective_sync_mode: "exclude",
      pending_link: true,
      encryption_enabled: true,
      encryption_vault_ready: false,
    });
    const ready = parseSnapshot({
      provider: "dropbox",
      selective_sync_mode: "exclude",
      pending_link: false,
      pending_dropbox_folder: true,
      encryption_enabled: true,
      encryption_vault_ready: true,
    });

    expect(linked.setup_phase).toBe("encryption");
    expect(unlinked.setup_phase).toBe("link");
    expect(ready.setup_phase).toBe("folder");
  });

  it.each(["set", "tuple", "frozenset"])("unwraps a tagged %s collection", (tag) => {
    const snapshot = parseSnapshot({
      provider: "dropbox",
      selective_sync_mode: "exclude",
      selective_sync_paths: { __maestral_type__: tag, items: ["/Archive"] },
    });
    expect(snapshot.selective_sync_paths).toEqual(["/Archive"]);
  });

  it("rejects unknown selective-sync values", () => {
    expect(() => parseSnapshot({ provider: "dropbox", selective_sync_mode: "legacy" })).toThrow(/mode/);
    expect(() => parseSelectiveSyncStatus("mixed")).toThrow(/status/);
    expect(parseSelectiveSyncStatus("partially included")).toBe("partially included");
  });

  it("rejects an unknown sync mode", () => {
    expect(() =>
      parseSnapshot({
        provider: "dropbox",
        sync_mode: "legacy",
        selective_sync_mode: "exclude",
      }),
    ).toThrow(/sync mode/);
  });

  it("rejects an unknown storage provider", () => {
    expect(() =>
      parseSnapshot({ provider: "onedrive", selective_sync_mode: "exclude" }),
    ).toThrow(/provider/);
  });

  it("keeps only folders from list_folder", () => {
    const folders = parseRemoteFolders([
      {
        __maestral_type__: "dataclass",
        class: "FolderMetadata",
        fields: { id: "1", name: "Docs", path_display: "/Docs", path_lower: "/docs" },
      },
      {
        __maestral_type__: "dataclass",
        class: "FileMetadata",
        fields: { id: "2", name: "readme", path_display: "/readme", path_lower: "/readme" },
      },
    ]);
    expect(folders).toHaveLength(1);
    expect(folders[0]?.name).toBe("Docs");
  });

  it("rejects an invalid event cursor", () => {
    expect(() => parseSyncEventPage({ cursor: -1, events: [] })).toThrow(/cursor/);
  });

  it("unwraps shared-link metadata and its tagged permission enums", () => {
    const link = parseSharedLink({
      __maestral_type__: "dataclass",
      class: "maestral.core.SharedLinkMetadata",
      fields: {
        url: "https://www.dropbox.com/scl/fi/abc/notes.txt",
        name: "notes.txt",
        path_lower: "/notes.txt",
        expires: {
          __maestral_type__: "datetime",
          value: "2027-01-02T03:04:05+00:00",
        },
        link_permissions: {
          __maestral_type__: "dataclass",
          class: "maestral.core.LinkPermissions",
          fields: {
            effective_audience: {
              __maestral_type__: "enum",
              class: "maestral.core.LinkAudience",
              value: "public",
            },
            link_access_level: {
              __maestral_type__: "enum",
              class: "maestral.core.LinkAccessLevel",
              value: "viewer",
            },
          },
        },
      },
    });

    expect(link).toEqual({
      url: "https://www.dropbox.com/scl/fi/abc/notes.txt",
      name: "notes.txt",
      path_lower: "/notes.txt",
      expires: "2027-01-02T03:04:05+00:00",
      audience: "public",
      access_level: "viewer",
    });
  });

  it("rejects unsafe shared-link URLs", () => {
    const value = {
      url: "http://example.com/file",
      path_lower: "/file",
      link_permissions: {},
    };
    expect(() => parseSharedLinks([value])).toThrow(/HTTPS/);
  });

  it("rejects unsafe paths in shared-link metadata", () => {
    expect(() =>
      parseSharedLinks([
        {
          url: "https://www.dropbox.com/scl/fi/abc/file",
          path_lower: "/safe/../file",
          link_permissions: {},
        },
      ]),
    ).toThrow(/path/);
  });
});
