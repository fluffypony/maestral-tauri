import { chmodSync, existsSync, lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export function setPortablePackageUmask(
  platform = process.platform,
  setUmask = (mode) => process.umask(mode),
) {
  return platform === "win32" ? null : setUmask(0o022);
}

export function normaliseExistingLinuxMainBinary({
  platform = process.platform,
  projectRoot = process.cwd(),
  target = null,
  targetDirectory = process.env.CARGO_TARGET_DIR?.trim(),
} = {}) {
  if (platform !== "linux") return null;

  const cargoTarget = targetDirectory
    ? isAbsolute(targetDirectory)
      ? targetDirectory
      : resolve(projectRoot, "src-tauri", targetDirectory)
    : resolve(projectRoot, "src-tauri", "target");
  const releaseDirectory = target
    ? join(cargoTarget, target, "release")
    : join(cargoTarget, "release");
  const executable = join(releaseDirectory, "maestral");
  if (!existsSync(executable)) return null;

  const metadata = lstatSync(executable);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`The existing Tauri executable is unsafe: ${executable}`);
  }
  chmodSync(executable, 0o755);
  return executable;
}
