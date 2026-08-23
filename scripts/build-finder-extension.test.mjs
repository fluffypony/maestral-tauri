import { describe, expect, it } from "vitest";
import { macosArchitecture } from "./build-finder-extension.mjs";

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
});

