import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  normaliseExistingLinuxMainBinary,
  setPortablePackageUmask,
} from "./package-permissions.mjs";

describe("package permissions", () => {
  it.each(["darwin", "linux"])("uses a portable umask on %s", (platform) => {
    const calls = [];
    const previous = setPortablePackageUmask(platform, (mode) => {
      calls.push(mode);
      return 0o077;
    });

    expect(calls).toEqual([0o022]);
    expect(previous).toBe(0o077);
  });

  it("does not change the Windows umask", () => {
    const calls = [];
    expect(setPortablePackageUmask("win32", (mode) => calls.push(mode))).toBeNull();
    expect(calls).toEqual([]);
  });

  it("makes a reused Linux application executable portable", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "maestral-package-modes-"));
    try {
      const release = join(projectRoot, "src-tauri", "target", "release");
      const executable = join(release, "maestral");
      mkdirSync(release, { recursive: true });
      writeFileSync(executable, "binary");
      chmodSync(executable, 0o700);

      expect(normaliseExistingLinuxMainBinary({ platform: "linux", projectRoot })).toBe(
        executable,
      );
      expect(statSync(executable).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("uses the explicit Cargo target directory and build target", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "maestral-package-target-"));
    try {
      const target = "aarch64-unknown-linux-gnu";
      const release = join(projectRoot, "src-tauri", "custom-target", target, "release");
      const executable = join(release, "maestral");
      mkdirSync(release, { recursive: true });
      writeFileSync(executable, "binary");
      chmodSync(executable, 0o700);

      expect(
        normaliseExistingLinuxMainBinary({
          platform: "linux",
          projectRoot,
          target,
          targetDirectory: "custom-target",
        }),
      ).toBe(executable);
      expect(statSync(executable).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
