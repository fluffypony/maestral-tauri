import { copyFile, chmod, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function hostTriple() {
  const output = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host: (.+)$/m.exec(output);
  if (!match) throw new Error("Could not read the Rust host target");
  return match[1];
}

export async function stageSidecar(source, target = process.env.MAESTRAL_TARGET_TRIPLE || hostTriple()) {
  if (!source) {
    throw new Error("Set MAESTRAL_SIDECAR or pass the PyInstaller executable as the first argument");
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(target)) throw new Error(`Invalid Rust target: ${target}`);

  const suffix = target.includes("windows") ? ".exe" : "";
  const directory = resolve("src-tauri", "binaries");
  const destination = resolve(directory, `maestral-ng-${target}${suffix}`);
  await mkdir(directory, { recursive: true });
  await copyFile(resolve(source), destination);
  if (process.platform !== "win32") await chmod(destination, 0o755);
  process.stdout.write(`Staged ${basename(source)} as ${destination}\n`);
  return destination;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await stageSidecar(process.argv[2] || process.env.MAESTRAL_SIDECAR);
}
