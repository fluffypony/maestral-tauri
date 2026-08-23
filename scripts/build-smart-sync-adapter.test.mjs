import { describe, expect, it } from "vitest";
import {
  smartSyncBundleConfig,
  smartSyncExecutableName,
  smartSyncTargetPlatform,
} from "./build-smart-sync-adapter.mjs";

describe("Smart Sync adapter packaging", () => {
  it("maps native build targets", () => {
    expect(smartSyncTargetPlatform("aarch64-apple-darwin")).toBe("darwin");
    expect(smartSyncTargetPlatform("x86_64-unknown-linux-gnu")).toBe("linux");
    expect(smartSyncTargetPlatform("aarch64-pc-windows-msvc")).toBe("win32");
  });

  it("uses the executable names required by core", () => {
    expect(smartSyncExecutableName("darwin")).toBe("maestral-smart-sync-macos");
    expect(smartSyncExecutableName("linux")).toBe("maestral-smart-sync-fuse");
    expect(smartSyncExecutableName("win32")).toBeNull();
  });

  it("declares the Linux FUSE runtime", () => {
    expect(smartSyncBundleConfig("/tmp/resources", "linux")).toEqual({
      bundle: {
        externalBin: [
          "binaries/maestral-ng",
          "binaries/maestral-smart-sync-fuse",
        ],
        resources: {
          "/tmp/resources/smart-sync/LICENSE.txt": "smart-sync/LICENSE.txt",
        },
        linux: {
          deb: { depends: ["fuse3"] },
          rpm: { depends: ["fuse3"] },
        },
      },
    });
  });

  it("does not package an adapter on Windows", () => {
    expect(smartSyncBundleConfig("C:\\resources", "win32")).toEqual({
      bundle: {},
    });
  });
});
