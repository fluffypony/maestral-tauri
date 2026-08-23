import { describe, expect, it } from "vitest";
import { finderEntitlements, macosArchitecture } from "./build-finder-extension.mjs";

describe("Finder extension targets", () => {
  it("maps Rust targets to Xcode architectures", () => {
    expect(macosArchitecture("aarch64-apple-darwin")).toBe("arm64");
    expect(macosArchitecture("x86_64-apple-darwin")).toBe("x86_64");
  });

  it("uses a supported host when the target is implicit", () => {
    expect(macosArchitecture(undefined, "arm64")).toBe("arm64");
    expect(macosArchitecture(undefined, "x64")).toBe("x86_64");
  });

  it("rejects non-macOS targets", () => {
    expect(() => macosArchitecture("x86_64-pc-windows-msvc")).toThrow(/do not support/);
  });

  it("binds Finder entitlements to the release team and App Group", () => {
    const entitlements = finderEntitlements("JT6GW3W9W6.org.getmaestral.maestral");

    expect(entitlements).toContain(
      "JT6GW3W9W6.org.getmaestral.maestral.finder-sync",
    );
    expect(entitlements).toContain("com.apple.security.app-sandbox");
    expect(entitlements).toContain("JT6GW3W9W6.org.getmaestral.maestral");
  });
});
