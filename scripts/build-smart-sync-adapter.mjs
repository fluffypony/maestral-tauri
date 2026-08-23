import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { macosArchitecture } from "./build-finder-extension.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function hostTriple() {
  const output = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host: (.+)$/m.exec(output);
  if (!match) throw new Error("Could not read the Rust host target");
  return match[1];
}

export function smartSyncTargetPlatform(target) {
  if (target.endsWith("-apple-darwin")) return "darwin";
  if (target.includes("-linux-")) return "linux";
  if (target.includes("-windows-")) return "win32";
  throw new Error(`Smart Sync packaging does not support ${target}`);
}

export function smartSyncExecutableName(platform) {
  if (platform === "darwin") return "maestral-smart-sync-macos";
  if (platform === "linux") return "maestral-smart-sync-fuse";
  if (platform === "win32") return null;
  throw new Error(`Smart Sync packaging does not support ${platform}`);
}

export function smartSyncBundleConfig(resourceDirectory, platform) {
  const adapterName = smartSyncExecutableName(platform);
  if (!adapterName) return { bundle: {} };
  const bundle = {
    externalBin: ["binaries/maestral-ng", `binaries/${adapterName}`],
    resources: {
      [join(resourceDirectory, "smart-sync", "LICENSE.txt")]:
        "smart-sync/LICENSE.txt",
    },
  };
  if (platform === "linux") {
    bundle.linux = {
      deb: { depends: ["fuse3"] },
      rpm: { depends: ["fuse3"] },
    };
  }
  return { bundle };
}

export function buildSmartSyncAdapter(options = {}) {
  const environment = options.environment ?? process.env;
  const target = options.target ?? environment.MAESTRAL_TARGET_TRIPLE ?? hostTriple();
  if (!/^[A-Za-z0-9_.-]+$/.test(target)) throw new Error(`Invalid Rust target: ${target}`);
  const platform = smartSyncTargetPlatform(target);
  if (platform === "win32") return null;
  if (platform !== process.platform) {
    throw new Error(`Build the Smart Sync adapter for ${target} on ${platform}`);
  }

  const sourceDirectory = resolve(
    projectRoot,
    options.sourceDirectory ??
      (environment.MAESTRAL_FILE_ACTIONS_DIR?.trim() || "../maestral-file-actions"),
  );
  const manifest = join(sourceDirectory, "Cargo.toml");
  if (!existsSync(manifest)) {
    throw new Error(`The Smart Sync adapter source is missing: ${manifest}`);
  }

  const buildRoot = resolve(projectRoot, "src-tauri", "target", "smart-sync", target);
  mkdirSync(buildRoot, { recursive: true, mode: 0o700 });
  const built =
    platform === "darwin"
      ? buildMacosAdapter({
          buildRoot,
          environment,
          groupId:
            options.groupId ??
            environment.MAESTRAL_MACOS_APP_GROUP_ID?.trim() ??
            (environment.APPLE_TEAM_ID?.trim()
              ? `${environment.APPLE_TEAM_ID.trim()}.org.getmaestral.maestral`
              : null),
          signingIdentity:
            options.signingIdentity ?? environment.APPLE_SIGNING_IDENTITY?.trim(),
          sourceDirectory,
          target,
        })
      : buildLinuxAdapter({ buildRoot, environment, sourceDirectory, target });

  const relativePath = smartSyncExecutableName(platform);
  const stageRoot = join(buildRoot, "resources");
  rmSync(stageRoot, { force: true, recursive: true });
  const licenseDirectory = join(stageRoot, "smart-sync");
  mkdirSync(licenseDirectory, { recursive: true, mode: 0o755 });
  copyFileSync(join(sourceDirectory, "LICENSE"), join(licenseDirectory, "LICENSE.txt"));

  const binaryDirectory = resolve(projectRoot, "src-tauri", "binaries");
  const suffix = target.includes("windows") ? ".exe" : "";
  const stagedAdapter = join(binaryDirectory, `${relativePath}-${target}${suffix}`);
  mkdirSync(binaryDirectory, { recursive: true, mode: 0o755 });
  copyFileSync(built.adapter, stagedAdapter);
  chmodSync(stagedAdapter, 0o755);

  return {
    adapter: stagedAdapter,
    config: smartSyncBundleConfig(stageRoot, platform),
    extension: built.extension ?? null,
    platform,
    relativePath,
    resourceDirectory: stageRoot,
    target,
  };
}

function buildLinuxAdapter({ buildRoot, environment, sourceDirectory, target }) {
  const cargoTarget = join(buildRoot, "cargo-target");
  runChecked(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--target",
      target,
      "--bin",
      "maestral-smart-sync-fuse",
      "--manifest-path",
      join(sourceDirectory, "Cargo.toml"),
    ],
    { environment: { ...environment, CARGO_TARGET_DIR: cargoTarget } },
  );
  const adapter = join(cargoTarget, target, "release", "maestral-smart-sync-fuse");
  requireFile(adapter, "The Linux Smart Sync adapter build is missing");
  return { adapter };
}

function buildMacosAdapter({
  buildRoot,
  environment,
  groupId,
  signingIdentity,
  sourceDirectory,
  target,
}) {
  const groupMatch = /^([A-Z0-9]{10})\.org\.getmaestral\.maestral$/.exec(groupId ?? "");
  if (!groupMatch) {
    throw new Error("The macOS Smart Sync App Group is invalid.");
  }
  const teamId = groupMatch[1];
  const project = join(sourceDirectory, "macos", "MaestralFinderSync.xcodeproj");
  requireFile(project, "The macOS Smart Sync project is missing", true);
  const derivedData = join(buildRoot, "derived-data");
  const architecture = macosArchitecture(target);
  runChecked(
    "xcodebuild",
    [
      "build",
      "-quiet",
      "-project",
      project,
      "-scheme",
      "MaestralSmartSync",
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=macOS",
      "-derivedDataPath",
      derivedData,
      "CODE_SIGNING_ALLOWED=NO",
      `ARCHS=${architecture}`,
      "ONLY_ACTIVE_ARCH=YES",
      `MAESTRAL_MACOS_APP_GROUP_ID=${groupId}`,
    ],
    { environment },
  );

  const products = join(derivedData, "Build", "Products", "Release");
  const adapter = join(products, "maestral-smart-sync-macos");
  const extension = join(products, "MaestralSmartSyncFileProvider.appex");
  requireFile(adapter, "The macOS Smart Sync controller build is missing");
  requireFile(extension, "The macOS Smart Sync extension build is missing", true);
  verifyArchitecture(adapter, architecture);
  verifyArchitecture(
    join(extension, "Contents", "MacOS", "MaestralSmartSyncFileProvider"),
    architecture,
  );
  const configuredGroup = runChecked("/usr/libexec/PlistBuddy", [
    "-c",
    "Print:MaestralAppGroupId",
    join(extension, "Contents", "Info.plist"),
  ]).trim();
  if (configuredGroup !== groupId) {
    throw new Error(`The Smart Sync extension uses the wrong App Group: ${configuredGroup}`);
  }
  const embeddedSettings = runChecked("strings", [adapter]);
  if (!embeddedSettings.includes(`<string>${groupId}</string>`)) {
    throw new Error("The Smart Sync controller does not contain the configured App Group.");
  }

  if (signingIdentity) {
    const controllerEntitlements = join(buildRoot, "SmartSyncController.entitlements.plist");
    const extensionEntitlements = join(buildRoot, "SmartSyncExtension.entitlements.plist");
    writeFileSync(controllerEntitlements, controllerEntitlementsPlist(groupId), { mode: 0o600 });
    writeFileSync(extensionEntitlements, extensionEntitlementsPlist(groupId), { mode: 0o600 });
    signMacosItem(adapter, signingIdentity, controllerEntitlements, teamId);
    signMacosItem(extension, signingIdentity, extensionEntitlements, teamId);
  }
  return { adapter, extension };
}

function verifyArchitecture(executable, expected) {
  const architectures = runChecked("lipo", ["-archs", executable]).trim().split(/\s+/);
  if (architectures.length !== 1 || architectures[0] !== expected) {
    throw new Error(`The Smart Sync adapter architecture is ${architectures.join(", ")}.`);
  }
}

function signMacosItem(path, identity, entitlements, teamId) {
  runChecked("codesign", [
    "--force",
    "--timestamp",
    "--options",
    "runtime",
    "--entitlements",
    entitlements,
    "--sign",
    identity,
    path,
  ]);
  runChecked("codesign", ["--verify", "--strict", "--verbose=2", path]);
  const signature = runChecked("codesign", ["--display", "--verbose=4", path]);
  if (!signature.includes(`TeamIdentifier=${teamId}`)) {
    throw new Error(`The signing identity does not belong to Apple team ${teamId}.`);
  }
}

function controllerEntitlementsPlist(groupId) {
  return plist(`  <key>com.apple.security.application-groups</key>
  <array>
    <string>${groupId}</string>
  </array>`);
}

function extensionEntitlementsPlist(groupId) {
  const teamId = groupId.split(".", 1)[0];
  return plist(`  <key>com.apple.application-identifier</key>
  <string>${teamId}.org.getmaestral.maestral.file-provider</string>
  <key>com.apple.security.app-sandbox</key>
  <true/>
  <key>com.apple.security.application-groups</key>
  <array>
    <string>${groupId}</string>
  </array>`);
}

function plist(contents) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${contents}
</dict>
</plist>
`;
}

function requireFile(path, message, directory = false) {
  if (!existsSync(path)) throw new Error(`${message}: ${path}`);
  const metadata = statSync(path);
  if (directory ? !metadata.isDirectory() : !metadata.isFile()) {
    throw new Error(`${message}: ${path}`);
  }
  return path;
}

function runChecked(command, args, { environment = process.env } = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: environment,
    stdio: "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || `${command} failed with status ${result.status}`,
    );
  }
  return `${result.stdout}\n${result.stderr}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildSmartSyncAdapter();
}
