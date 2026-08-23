import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  appxVersion,
  fileActionBundleConfig,
  nativeWindowsArchitecture,
} from "./build-windows-file-actions.mjs";

describe("Windows file-action packaging", () => {
  it("uses the native Windows architecture under emulation", () => {
    expect(
      nativeWindowsArchitecture(
        { PROCESSOR_ARCHITEW6432: "ARM64", PROCESSOR_ARCHITECTURE: "AMD64" },
        "x64",
      ),
    ).toBe("arm64");
    expect(nativeWindowsArchitecture({ PROCESSOR_ARCHITECTURE: "AMD64" }, "x64")).toBe(
      "x64",
    );
    expect(nativeWindowsArchitecture({}, "ia32")).toBe("x86");
  });

  it("rejects an unknown Windows architecture", () => {
    expect(() => nativeWindowsArchitecture({}, "mips64")).toThrow(/not supported/);
  });

  it("maps semantic versions to four-part MSIX versions", () => {
    expect(appxVersion("1.2.3")).toBe("1.2.3.0");
    expect(appxVersion("1.2.3-beta.1")).toBe("1.2.3.0");
    expect(() => appxVersion("1.2")).toThrow(/cannot form/);
    expect(() => appxVersion("1.70000.3")).toThrow(/exceeds/);
  });

  it("places every external package file beside the app", () => {
    const installerDirectory = "C:\\source\\windows";
    const files = {
      dll: "C:\\stage\\MaestralExplorerCommand.dll",
      helper: "C:\\stage\\maestral-file-action.exe",
      package: "C:\\stage\\MaestralFileActions.msix",
      managementScript: "C:\\source\\Manage-MaestralFileActions.ps1",
      storeLogo: "C:\\stage\\Assets\\StoreLogo.png",
      square44Logo: "C:\\stage\\Assets\\Square44x44Logo.png",
      square150Logo: "C:\\stage\\Assets\\Square150x150Logo.png",
    };
    const config = fileActionBundleConfig(files, {
      certificateThumbprint: "A".repeat(40),
      timestampUrl: "https://timestamp.example",
      installerDirectory,
    });

    expect(config.bundle.resources).toEqual({
      [files.dll]: "MaestralExplorerCommand.dll",
      [files.helper]: "maestral-file-action.exe",
      [files.package]: "MaestralFileActions.msix",
      [files.managementScript]: "Manage-MaestralFileActions.ps1",
      [files.storeLogo]: "Assets/StoreLogo.png",
      [files.square44Logo]: "Assets/Square44x44Logo.png",
      [files.square150Logo]: "Assets/Square150x150Logo.png",
    });
    expect(config.bundle.windows).toMatchObject({
      certificateThumbprint: "A".repeat(40),
      timestampUrl: "https://timestamp.example",
      tsp: true,
      nsis: {
        installMode: "currentUser",
        installerHooks: join(installerDirectory, "file-actions.nsh"),
      },
      wix: {
        fragmentPaths: [join(installerDirectory, "file-actions.wxs")],
        componentGroupRefs: ["MaestralFileActionsInstaller"],
      },
    });
  });
});
