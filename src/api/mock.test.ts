import { describe, expect, it } from "vitest";
import { MockDaemonApi } from "./mock";

describe("mock daemon selective sync", () => {
  it("moves an encrypted linked account through vault setup", async () => {
    const daemon = new MockDaemonApi("link");

    await daemon.configureEncryption("/Maestral Vault");
    await daemon.link("dbx-code", false);
    expect((await daemon.snapshot()).setup_phase).toBe("encryption");

    await daemon.initialiseEncryptedVault("correct horse");
    const snapshot = await daemon.snapshot();
    expect(snapshot.setup_phase).toBe("folder");
    expect(snapshot.encryption_vault_ready).toBe(true);
    expect(snapshot.encryption_vault_open).toBe(true);
    expect(daemon.calls.slice(0, 3)).toEqual([
      {
        method: "configure_encryption",
        params: { remote_path: "/Maestral Vault" },
      },
      {
        method: "link",
        params: { code: "dbx-code", allow_plaintext_keyring: false },
      },
      {
        method: "initialise_encrypted_vault",
        params: { password: "correct horse" },
      },
    ]);
  });

  it("selects Google Drive before its loopback link", async () => {
    const daemon = new MockDaemonApi("link");

    await daemon.setProvider("google_drive");
    await expect(daemon.getAuthUrl()).resolves.toContain("127.0.0.1");
    await daemon.link(null, false);

    expect((await daemon.snapshot()).provider).toBe("google_drive");
    expect(daemon.calls).toEqual([
      { method: "set_provider", params: { provider: "google_drive" } },
      { method: "get_auth_url", params: undefined },
      { method: "link", params: { allow_plaintext_keyring: false } },
    ]);
  });

  it("replaces the mode and complete path set atomically", async () => {
    const daemon = new MockDaemonApi();

    await daemon.setSelectiveSync("include", ["/Projects/App", "/Projects/App/src", "/Notes"]);

    const snapshot = await daemon.snapshot();
    expect(snapshot.selective_sync_mode).toBe("include");
    expect(snapshot.selective_sync_paths).toEqual(["/notes", "/projects/app"]);
    await expect(daemon.selectiveSyncStatus("/Projects")).resolves.toBe("partially included");
    await expect(daemon.selectiveSyncStatus("/Projects/App")).resolves.toBe("included");
    await expect(daemon.selectiveSyncStatus("/Photos")).resolves.toBe("excluded");
  });

  it("selects Smart Sync before the local root is created", async () => {
    const daemon = new MockDaemonApi("folder");

    await daemon.setSyncMode("virtual");
    await daemon.createDropboxDirectory("/Users/avery/Maestral");

    const snapshot = await daemon.snapshot();
    expect(snapshot.sync_mode).toBe("virtual");
    expect(snapshot.setup_phase).toBe("selective_sync");
    expect(daemon.calls).toContainEqual({
      method: "set_sync_mode",
      params: { mode: "virtual" },
    });
  });

  it("reports an unavailable Smart Sync backend for platform demos", async () => {
    const daemon = new MockDaemonApi(
      "folder",
      false,
      false,
      "dropbox",
      false,
      false,
    );

    expect((await daemon.snapshot()).virtual_files).toMatchObject({
      backend: "unsupported",
      supported: false,
    });
  });

  it("sets the symlink policy as a Boolean property", async () => {
    const daemon = new MockDaemonApi();

    await daemon.setProperty("ignore_symlinks", true);

    expect((await daemon.snapshot()).ignore_symlinks).toBe(true);
  });

  it("lists exact direct links without creating a missing link", async () => {
    const daemon = new MockDaemonApi();

    await expect(daemon.listDirectSharedLinks("/Missing.txt")).resolves.toEqual([]);
    expect(daemon.calls).toEqual([
      {
        method: "list_shared_links",
        params: { dbx_path: "/Missing.txt", direct_only: true },
      },
    ]);
  });

  it("creates a public viewer link with tagged enum values after a direct call", async () => {
    const daemon = new MockDaemonApi();

    const link = await daemon.createPublicSharedLink("/Notes/new.txt");

    expect(link.path_lower).toBe("/notes/new.txt");
    expect(daemon.calls).toEqual([
      {
        method: "create_shared_link",
        params: {
          dbx_path: "/Notes/new.txt",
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
        },
      },
    ]);
  });
});
