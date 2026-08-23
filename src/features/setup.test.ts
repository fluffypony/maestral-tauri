import { describe, expect, it } from "vitest";
import type { StorageProvider } from "../api/contracts";
import {
  linkProviderAccount,
  looksLikeOfficialDropboxFolder,
  openProviderAuth,
  providerLabel,
  providerUsesAuthCode,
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

    await openProviderAuth(api, "dropbox", async (url) => {
      calls.push(`open:${url}`);
    });

    expect(calls).toEqual([
      "provider:dropbox",
      "auth-url",
      "open:https://accounts.example.test/authorize",
    ]);
  });

  it("links Dropbox with its code and does not open a second page", async () => {
    const calls: string[] = [];

    await linkProviderAccount(authApi(calls), "dropbox", "dbx-code", false, async () => {
      calls.push("open");
    });

    expect(calls).toEqual(["provider:dropbox", "link:dbx-code:false"]);
  });

  it("opens Google OAuth and links through the loopback without a code", async () => {
    const calls: string[] = [];

    await linkProviderAccount(authApi(calls), "google_drive", "unused", true, async (url) => {
      calls.push(`open:${url}`);
    });

    expect(calls).toEqual([
      "provider:google_drive",
      "auth-url",
      "open:https://accounts.example.test/authorize",
      "link:null:true",
    ]);
  });
});

function authApi(calls: string[]) {
  return {
    async setProvider(provider: StorageProvider): Promise<void> {
      calls.push(`provider:${provider}`);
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
