import { access, copyFile, readFile, readdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const debDirectory = resolve("src-tauri", "target", "release", "bundle", "deb");
const debs = (await readdir(debDirectory)).filter((name) => name.endsWith(".deb"));
if (debs.length !== 1) {
  throw new Error(`Expected one Tauri deb package in ${debDirectory}, found ${debs.length}`);
}

await copyFile(resolve(debDirectory, debs[0]), resolve("flatpak", "maestral.deb"));
const sharedModules = resolve("flatpak", "shared-modules");
try {
  await access(resolve(sharedModules, ".git"));
} catch {
  const clone = spawnSync(
    "git",
    [
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      "https://github.com/flathub/shared-modules.git",
      sharedModules,
    ],
    { stdio: "inherit" },
  );
  if (clone.error) throw clone.error;
  if (clone.status !== 0) process.exit(clone.status ?? 1);
}
const checkout = spawnSync(
  "git",
  ["checkout", "fc02b3fe3ab962549878d912aa93b888d80931e6"],
  {
    cwd: sharedModules,
    stdio: "inherit",
  },
);
if (checkout.error) throw checkout.error;
if (checkout.status !== 0) process.exit(checkout.status ?? 1);

const appIndicatorManifest = resolve(
  sharedModules,
  "libayatana-appindicator",
  "libayatana-appindicator-gtk3.json",
);
const appIndicator = JSON.parse(await readFile(appIndicatorManifest, "utf8"));
const cmakeModules = [
  appIndicator,
  ...appIndicator.modules.filter((module) => typeof module === "object"),
];
for (const name of ["libayatana-appindicator", "ayatana-ido", "libayatana-indicator"]) {
  const module = cmakeModules.find((candidate) => candidate.name === name);
  if (!module) throw new Error(`The pinned shared modules are missing ${name}`);
  module["config-opts"] ??= [];
  if (!module["config-opts"].includes("-DCMAKE_INSTALL_LIBDIR=lib")) {
    module["config-opts"].push("-DCMAKE_INSTALL_LIBDIR=lib");
  }
}
await writeFile(appIndicatorManifest, `${JSON.stringify(appIndicator, null, 2)}\n`);

const result = spawnSync(
  "flatpak-builder",
  ["--force-clean", "--repo=flatpak-repo", "flatpak-build", "flatpak/org.getmaestral.maestral.yml"],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
