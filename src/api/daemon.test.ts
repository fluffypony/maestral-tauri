import { describe, expect, it } from "vitest";
import { linkParams } from "./daemon";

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
