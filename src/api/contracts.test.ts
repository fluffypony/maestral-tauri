import { describe, expect, it } from "vitest";
import { parseHandshake, parseRemoteFolders, parseSnapshot, parseSyncEventPage } from "./contracts";

describe("daemon contracts", () => {
  it("rejects an incompatible protocol", () => {
    expect(() =>
      parseHandshake({ protocol_version: 2, daemon_version: "2.0", methods: [], properties: {} }),
    ).toThrow(/protocol 1/);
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
      excluded_items: {
        __maestral_type__: "set",
        items: ["/Archive", "/Photos/Raw"],
      },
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
    expect(snapshot.excluded_items).toEqual(["/Archive", "/Photos/Raw"]);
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
      excluded_items: { __maestral_type__: tag, items: ["/Archive"] },
    });
    expect(snapshot.excluded_items).toEqual(["/Archive"]);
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
