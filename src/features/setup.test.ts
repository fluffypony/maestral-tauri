import { describe, expect, it } from "vitest";
import { looksLikeOfficialDropboxFolder } from "./setup";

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
