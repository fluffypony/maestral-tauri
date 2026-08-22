import { describe, expect, it } from "vitest";
import {
  parseHandshake,
  parseRemoteFolders,
  parseSelectiveSyncStatus,
  parseSnapshot,
  parseSyncEventPage,
} from "./contracts";

const requiredMethods = [
  "get_app_snapshot",
  "wait_for_sync_events",
  "status_change_longpoll",
  "get_auth_url",
  "link",
  "create_dropbox_directory",
  "list_folder",
  "set_selective_sync",
  "selective_sync_status",
  "start_sync",
  "stop_sync",
  "unlink",
  "clear_fatal_errors",
  "shutdown_daemon",
];
const requiredReads = ["selective_sync_mode", "selective_sync_paths", "ignore_symlinks"];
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

  it.each(["set_selective_sync", "selective_sync_status"])(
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
      status: "Syncing",
      pending_link: false,
      pending_dropbox_folder: false,
      pending_first_download: true,
      account: {
        __maestral_type__: "dataclass",
        class: "AccountInfo",
        fields: { display_name: "Avery Morgan", email: "avery@example.com" },
      },
      space_usage: { used: 25, allocated: 100 },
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
    });

    expect(snapshot.setup_phase).toBe("selective_sync");
    expect(snapshot.activity[0]?.direction).toBe("up");
    expect(snapshot.activity[0]?.status).toBe("done");
    expect(snapshot.selective_sync_mode).toBe("include");
    expect(snapshot.selective_sync_paths).toEqual(["/Archive", "/Photos/Raw"]);
    expect(snapshot.ignore_symlinks).toBe(true);
    expect(snapshot.account?.email).toBe("avery@example.com");
    expect(snapshot.space_usage).toEqual({ used: 25, allocated: 100 });
    expect(snapshot.sync_errors[0]).toMatchObject({
      title: "Could not sync",
      message: "Access denied",
      dbx_path: "/Notes.txt",
    });
  });

  it.each(["set", "tuple", "frozenset"])("unwraps a tagged %s collection", (tag) => {
    const snapshot = parseSnapshot({
      selective_sync_mode: "exclude",
      selective_sync_paths: { __maestral_type__: tag, items: ["/Archive"] },
    });
    expect(snapshot.selective_sync_paths).toEqual(["/Archive"]);
  });

  it("rejects unknown selective-sync values", () => {
    expect(() => parseSnapshot({ selective_sync_mode: "legacy" })).toThrow(/mode/);
    expect(() => parseSelectiveSyncStatus("mixed")).toThrow(/status/);
    expect(parseSelectiveSyncStatus("partially included")).toBe("partially included");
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
});
