import { describe, expect, it } from "vitest";
import { configureEncryptionParams, linkParams, vaultPasswordParams } from "./daemon";

describe("provider authorisation RPC", () => {
  it("sends the Dropbox authorisation code", () => {
    expect(linkParams("dbx-code", false)).toEqual({
      code: "dbx-code",
      allow_plaintext_keyring: false,
    });
  });

  it("omits the code for the Google Drive loopback", () => {
    const params = linkParams(null, true);

    expect(params).toEqual({ allow_plaintext_keyring: true });
    expect(params).not.toHaveProperty("code");
  });
});

describe("encrypted vault RPC", () => {
  it("omits the optional cache path when the daemon should choose it", () => {
    expect(configureEncryptionParams("/Maestral Vault")).toEqual({
      remote_path: "/Maestral Vault",
    });
  });

  it("sends an explicit private cache path when one is supplied", () => {
    expect(configureEncryptionParams("/Vault", "/private/cache")).toEqual({
      remote_path: "/Vault",
      cache_path: "/private/cache",
    });
  });

  it("uses the exact password parameter name", () => {
    expect(vaultPasswordParams("correct horse")).toEqual({ password: "correct horse" });
  });
});
