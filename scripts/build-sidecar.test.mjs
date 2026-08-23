import { describe, expect, it } from "vitest";
import {
  pyinstallerSigningArgs,
  pythonPlatformArchitecture,
  targetArchitecture,
} from "./build-sidecar.mjs";

describe("sidecar target safety", () => {
  it("maps Rust targets", () => {
    expect(targetArchitecture("aarch64-pc-windows-msvc")).toBe("arm64");
    expect(targetArchitecture("x86_64-pc-windows-msvc")).toBe("x64");
    expect(targetArchitecture("i686-pc-windows-msvc")).toBe("x86");
  });

  it("uses the Python build platform under Windows emulation", () => {
    expect(pythonPlatformArchitecture("win-amd64", 64)).toBe("x64");
    expect(pythonPlatformArchitecture("win-arm64", 64)).toBe("arm64");
    expect(pythonPlatformArchitecture("win32", 32)).toBe("x86");
  });

  it("recognises common Linux platform tags", () => {
    expect(pythonPlatformArchitecture("linux-x86_64", 64)).toBe("x64");
    expect(pythonPlatformArchitecture("linux-aarch64", 64)).toBe("arm64");
    expect(pythonPlatformArchitecture("linux-i686", 32)).toBe("x86");
  });

  it("signs every embedded macOS binary with the package identity", () => {
    expect(
      pyinstallerSigningArgs(
        "aarch64-apple-darwin",
        "Developer ID Application: Maestral",
      ),
    ).toEqual(["--codesign-identity", "Developer ID Application: Maestral"]);
    expect(
      pyinstallerSigningArgs(
        "x86_64-unknown-linux-gnu",
        "Developer ID Application: Maestral",
      ),
    ).toEqual([]);
  });
});
