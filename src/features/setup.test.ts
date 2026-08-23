import { describe, expect, it } from "vitest";
import type { StorageProvider } from "../api/contracts";
import {
  DEFAULT_REMOTE_VAULT_PATH,
  linkProviderAccount,
  looksLikeOfficialDropboxFolder,
  openProviderAuth,
  prepareProviderAccount,
  providerLabel,
  providerUsesAuthCode,
  validRemoteVaultPath,
  validateVaultPassword,
} from "./setup";

describe("Dropbox folder warning", () => {
  it("flags default official client folder names", () => {
    expect(looksLikeOfficialDropboxFolder("/Users/me/Dropbox")).toBe(true);
    expect(looksLikeOfficialDropboxFolder("C:\\Users\\me\\Dropbox (Personal)")).toBe(true);
    expect(looksLikeOfficialDropboxFolder("/home/me/Dropbox (Business)/")).toBe(true);
  });

  it("allows a separate Maestral folder", () => {
    expect(looksLikeOfficialDropboxFolder("/Users/me/Dropbox (Maestral)")).toBe(false);
  });
});

describe("storage provider setup", () => {
  it("uses precise names and keeps the Dropbox code step", () => {
    expect(providerLabel("dropbox")).toBe("Dropbox");
    expect(providerLabel("google_drive")).toBe("Google Drive");
    expect(providerUsesAuthCode("dropbox")).toBe(true);
    expect(providerUsesAuthCode("google_drive")).toBe(false);
  });

  it("selects Dropbox before it opens the authorisation page", async () => {
    const calls: string[] = [];
    const api = authApi(calls);

    await openProviderAuth(api, "dropbox", { mode: "standard" }, async (url) => {
      calls.push(`open:${url}`);
    });

    expect(calls).toEqual([
      "provider:dropbox",
      "encryption:off",
      "auth-url",
      "open:https://accounts.example.test/authorize",
    ]);
  });

  it("links Dropbox with its code and does not open a second page", async () => {
    const calls: string[] = [];

    await linkProviderAccount(
      authApi(calls),
      "dropbox",
      { mode: "cryptomator", vaultPath: "/Maestral Vault" },
      "dbx-code",
      false,
      async () => {
        calls.push("open");
      },
    );

    expect(calls).toEqual([
      "provider:dropbox",
      "encryption:on:/Maestral Vault:default",
      "link:dbx-code:false",
    ]);
  });

  it("opens Google OAuth and links through the loopback without a code", async () => {
    const calls: string[] = [];

    await linkProviderAccount(
      authApi(calls),
      "google_drive",
      { mode: "standard" },
      "unused",
      true,
      async (url) => {
        calls.push(`open:${url}`);
      },
    );

    expect(calls).toEqual([
      "provider:google_drive",
      "encryption:off",
      "auth-url",
      "open:https://accounts.example.test/authorize",
      "link:null:true",
    ]);
  });

  it("configures the selected provider before provider authorisation", async () => {
    const calls: string[] = [];

    await prepareProviderAccount(authApi(calls), "google_drive", {
      mode: "cryptomator",
      vaultPath: DEFAULT_REMOTE_VAULT_PATH,
    });

    expect(calls).toEqual([
      "provider:google_drive",
      "encryption:on:/Maestral Vault:default",
    ]);
  });

  it("accepts only absolute non-root remote vault paths", () => {
    expect(validRemoteVaultPath(DEFAULT_REMOTE_VAULT_PATH)).toBe(true);
    expect(validRemoteVaultPath("/Team/Vault")).toBe(true);
    expect(validRemoteVaultPath("/")).toBe(false);
    expect(validRemoteVaultPath("Vault")).toBe(false);
    expect(validRemoteVaultPath("/Team/../Vault")).toBe(false);
    expect(validRemoteVaultPath("/Team//Vault")).toBe(false);
  });

  it("requires matching passwords only when a vault is created", () => {
    expect(validateVaultPassword("create", "", "")).toMatch(/Enter/);
    expect(validateVaultPassword("create", "first", "second")).toMatch(/match/);
    expect(validateVaultPassword("create", "same", "same")).toBe("");
    expect(validateVaultPassword("attach", "existing", "different")).toBe("");
  });
});

function authApi(calls: string[]) {
  return {
    async setProvider(provider: StorageProvider): Promise<void> {
      calls.push(`provider:${provider}`);
    },
    async configureEncryption(remotePath: string, cachePath?: string): Promise<void> {
      calls.push(`encryption:on:${remotePath}:${cachePath ?? "default"}`);
    },
    async disableEncryption(): Promise<void> {
      calls.push("encryption:off");
    },
    async getAuthUrl(): Promise<string> {
      calls.push("auth-url");
      return "https://accounts.example.test/authorize";
    },
    async link(code: string | null, allowPlaintextKeyring: boolean): Promise<number> {
      calls.push(`link:${String(code)}:${allowPlaintextKeyring}`);
      return 0;
    },
  };
}
