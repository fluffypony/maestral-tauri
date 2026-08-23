import { describe, expect, it } from "vitest";
import {
  cryptomatorBundleEnvironment,
  javaArchitecture,
  javaMajor,
  launcherRelativePath,
} from "./build-cryptomator-sidecar.mjs";

describe("Cryptomator runtime packaging", () => {
  it("requires a current JDK version", () => {
    expect(javaMajor('openjdk version "26.0.2" 2026-07-21')).toBe(26);
    expect(javaMajor('java version "25.0.1" 2025-10-21 LTS')).toBe(25);
  });

  it("maps JDK architecture names to release targets", () => {
    expect(javaArchitecture("    os.arch = aarch64\n")).toBe("arm64");
    expect(javaArchitecture("    os.arch = amd64\n")).toBe("x64");
  });

  it("uses each jpackage app-image launcher layout", () => {
    expect(launcherRelativePath("darwin")).toContain(
      "maestral-cryptomator-sidecar.app/Contents/MacOS/maestral-cryptomator-sidecar",
    );
    expect(launcherRelativePath("linux")).toBe(
      "cryptomator/maestral-cryptomator-sidecar/bin/maestral-cryptomator-sidecar",
    );
    expect(launcherRelativePath("win32")).toBe(
      "cryptomator/maestral-cryptomator-sidecar/maestral-cryptomator-sidecar.exe",
    );
  });

  it("exposes the nested JVM library to the AppImage dependency scan", () => {
    expect(
      cryptomatorBundleEnvironment("/tmp/maestral-resources", {
        platform: "linux",
        environment: { LD_LIBRARY_PATH: "/opt/extra-libs" },
      }),
    ).toEqual({
      LD_LIBRARY_PATH:
        "/tmp/maestral-resources/cryptomator/maestral-cryptomator-sidecar/lib/runtime/lib/server:/opt/extra-libs",
    });
    expect(
      cryptomatorBundleEnvironment("/tmp/maestral-resources", {
        platform: "darwin",
      }),
    ).toEqual({});
  });
});
