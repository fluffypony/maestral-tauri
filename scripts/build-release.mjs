import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { buildFinderExtension } from "./build-finder-extension.mjs";
import { buildCryptomatorSidecar } from "./build-cryptomator-sidecar.mjs";
import { buildSidecar } from "./build-sidecar.mjs";
import { buildSmartSyncAdapter } from "./build-smart-sync-adapter.mjs";
import { buildWindowsFileActions } from "./build-windows-file-actions.mjs";
import {
  normaliseExistingLinuxMainBinary,
  setPortablePackageUmask,
} from "./package-permissions.mjs";
import { runPnpm } from "./run-pnpm.mjs";
import { stageSidecar } from "./stage-sidecar.mjs";

setPortablePackageUmask();

const args = process.argv.slice(2);
const targetFlags = [args.indexOf("--target"), args.indexOf("-t")].filter(
  (index) => index >= 0,
);
const inlineTargetArguments = args.filter(
  (argument) => argument.startsWith("--target=") || argument.startsWith("-t="),
);
if (targetFlags.length + inlineTargetArguments.length > 1) {
  throw new Error("Release build cannot start. Set the target only once.");
}
const targetFlag = targetFlags[0] ?? -1;
if (targetFlag >= 0 && (!args[targetFlag + 1] || args[targetFlag + 1].startsWith("-"))) {
  throw new Error("Release build cannot start. --target needs a target triple.");
}
const inlineTargetArgument = inlineTargetArguments[0];
const inlineTarget = inlineTargetArgument?.slice(inlineTargetArgument.indexOf("=") + 1);
if (inlineTargetArgument && !inlineTarget) {
  throw new Error("Release build cannot start. --target needs a target triple.");
}
const argumentTarget = targetFlag >= 0 ? args[targetFlag + 1] : inlineTarget;
const target = argumentTarget ?? process.env.MAESTRAL_TARGET_TRIPLE?.trim();
const targetsMacos = target ? target.endsWith("-apple-darwin") : process.platform === "darwin";
const targetsLinux = target ? target.includes("-linux-") : process.platform === "linux";
const targetsWindows = target ? target.includes("-windows-") : process.platform === "win32";

if (!["darwin", "linux", "win32"].includes(process.platform)) {
  throw new Error("Release sidecar builds support macOS, Linux, and Windows hosts");
}
if (targetsMacos && process.platform !== "darwin") {
  throw new Error("A macOS release must run on macOS.");
}

const required = ["MAESTRAL_UPDATER_PUBLIC_KEY", "TAURI_SIGNING_PRIVATE_KEY"];
if (targetsWindows) {
  required.push(
    "MAESTRAL_WINDOWS_CERTIFICATE_THUMBPRINT",
    "MAESTRAL_WINDOWS_TIMESTAMP_URL",
  );
}
const missing = required.filter((name) => !process.env[name]?.trim());
if (missing.length > 0) {
  throw new Error(`Release build cannot start. Set: ${missing.join(", ")}`);
}

let macosAppGroup = null;
let macosTeamId = null;
if (targetsMacos) {
  if (!process.env.APPLE_SIGNING_IDENTITY?.trim()) {
    throw new Error("Release build cannot start. Set APPLE_SIGNING_IDENTITY.");
  }
  macosTeamId = process.env.APPLE_TEAM_ID?.trim();
  if (!macosTeamId) {
    throw new Error("Release build cannot start. Set APPLE_TEAM_ID.");
  }
  if (!/^[A-Z0-9]{10}$/.test(macosTeamId)) {
    throw new Error(
      "Release build cannot start. APPLE_TEAM_ID must contain 10 capital letters or digits.",
    );
  }

  const apiCredentials = ["APPLE_API_ISSUER", "APPLE_API_KEY", "APPLE_API_KEY_PATH"];
  const idCredentials = ["APPLE_ID", "APPLE_PASSWORD"];
  const hasApiCredentials = apiCredentials.every((name) => process.env[name]?.trim());
  const hasIdCredentials = idCredentials.every((name) => process.env[name]?.trim());
  if (!hasApiCredentials && !hasIdCredentials) {
    throw new Error(
      `Release build cannot start. Set either ${apiCredentials.join(", ")} or ${idCredentials.join(", ")} for notarisation.`,
    );
  }
  macosAppGroup = `${macosTeamId}.org.getmaestral.maestral`;
}

const sidecar = buildSidecar({
  signingIdentity: targetsMacos ? process.env.APPLE_SIGNING_IDENTITY.trim() : null,
  target,
});
await stageSidecar(sidecar.executable, sidecar.target);
const cryptomator = buildCryptomatorSidecar({
  target: sidecar.target,
  signingIdentity: targetsMacos ? process.env.APPLE_SIGNING_IDENTITY.trim() : null,
  sign: targetsWindows,
});
const fileActions = targetsWindows
  ? buildWindowsFileActions({ target: sidecar.target, release: true })
  : null;

const releaseArgs = [...args];
if (!argumentTarget && target) releaseArgs.push("--target", target);
const buildEnvironment = {
  ...process.env,
  ...cryptomator.bundleEnvironment,
  MAESTRAL_CRYPTOMATOR_LAUNCHER: cryptomator.launcher,
};
let temporaryDirectory = null;
let smartSync = null;

try {
  if (targetsMacos) {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "maestral-release-"));
    const entitlementsPath = join(temporaryDirectory, "Entitlements.plist");
    writeFileSync(entitlementsPath, macosEntitlements(macosAppGroup), { mode: 0o600 });
    const finderExtensionPath = buildFinderExtension({
      buildDirectory: temporaryDirectory,
      groupId: macosAppGroup,
      signingIdentity: process.env.APPLE_SIGNING_IDENTITY.trim(),
      target,
    });
    smartSync = buildSmartSyncAdapter({
      groupId: macosAppGroup,
      signingIdentity: process.env.APPLE_SIGNING_IDENTITY.trim(),
      target: sidecar.target,
    });
    buildEnvironment.MAESTRAL_MACOS_APP_GROUP_ID = macosAppGroup;
    releaseArgs.push(
      "--features",
      "macos-app-group",
      "--config",
      JSON.stringify({
        bundle: {
          macOS: {
            entitlements: entitlementsPath,
            files: {
              "PlugIns/MaestralFinderSync.appex": finderExtensionPath,
              "PlugIns/MaestralSmartSyncFileProvider.appex": smartSync.extension,
            },
          },
        },
      }),
    );
  } else if (targetsLinux) {
    smartSync = buildSmartSyncAdapter({ target: sidecar.target });
  }
  if (smartSync) {
    buildEnvironment.MAESTRAL_SMART_SYNC_ADAPTER = smartSync.relativePath;
  }
  const fileActionBundle = fileActions?.config.bundle ?? {};
  const smartSyncBundle = smartSync?.config.bundle ?? {};
  releaseArgs.push(
    "--config",
    JSON.stringify({
      bundle: {
        ...smartSyncBundle,
        ...fileActionBundle,
        resources: {
          ...cryptomator.config.bundle.resources,
          ...(smartSync?.config.bundle.resources ?? {}),
          ...(fileActionBundle.resources ?? {}),
        },
      },
    }),
  );

  normaliseExistingLinuxMainBinary({ target: target ? sidecar.target : null });

  const result = runPnpm(["tauri", "build", ...releaseArgs], {
    env: buildEnvironment,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`The release build failed with status ${result.status}`);
  }

  if (targetsMacos) {
    verifyMacosBundle(macosBundlePath(target), macosAppGroup, macosTeamId);
  }
} finally {
  if (temporaryDirectory) rmSync(temporaryDirectory, { force: true, recursive: true });
}

function macosEntitlements(groupId) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.application-groups</key>
  <array>
    <string>${groupId}</string>
  </array>
</dict>
</plist>
`;
}

function macosBundlePath(selectedTarget) {
  const configuredTargetDirectory = process.env.CARGO_TARGET_DIR?.trim();
  const targetDirectory = configuredTargetDirectory
    ? isAbsolute(configuredTargetDirectory)
      ? configuredTargetDirectory
      : resolve("src-tauri", configuredTargetDirectory)
    : resolve("src-tauri", "target");
  const buildDirectory = selectedTarget ? join(targetDirectory, selectedTarget) : targetDirectory;
  return join(buildDirectory, "release", "bundle", "macos", "Maestral.app");
}

function verifyMacosBundle(appPath, groupId, teamId) {
  if (!existsSync(appPath)) {
    throw new Error(`The signed macOS app is missing: ${appPath}`);
  }
  if (existsSync(join(appPath, "Contents", "embedded.provisionprofile"))) {
    throw new Error("The Team-ID App Group release must not contain a provisioning profile.");
  }

  runChecked("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  for (const executable of ["maestral", "maestral-ng"]) {
    const path = join(appPath, "Contents", "MacOS", executable);
    const signature = runChecked("codesign", ["--display", "--verbose=4", path]);
    if (!signature.includes(`TeamIdentifier=${teamId}`)) {
      throw new Error(`${executable} is not signed by Apple team ${teamId}.`);
    }
    if (!signature.includes("Authority=Developer ID Application:")) {
      throw new Error(`${executable} does not have a Developer ID Application signature.`);
    }

    const entitlements = runChecked("codesign", [
      "--display",
      "--entitlements",
      "-",
      "--xml",
      path,
    ]);
    if (!entitlements.includes(`<string>${groupId}</string>`)) {
      throw new Error(`${executable} does not claim the ${groupId} App Group.`);
    }
  }

  const extensionPath = join(appPath, "Contents", "PlugIns", "MaestralFinderSync.appex");
  if (!existsSync(extensionPath)) {
    throw new Error(`The Finder extension is missing: ${extensionPath}`);
  }
  if (existsSync(join(extensionPath, "Contents", "embedded.provisionprofile"))) {
    throw new Error("The Finder extension must not contain a provisioning profile.");
  }
  const extensionSignature = runChecked("codesign", [
    "--display",
    "--verbose=4",
    extensionPath,
  ]);
  if (!extensionSignature.includes(`TeamIdentifier=${teamId}`)) {
    throw new Error(`The Finder extension is not signed by Apple team ${teamId}.`);
  }
  if (!extensionSignature.includes("Authority=Developer ID Application:")) {
    throw new Error("The Finder extension does not have a Developer ID Application signature.");
  }
  const extensionEntitlements = runChecked("codesign", [
    "--display",
    "--entitlements",
    "-",
    "--xml",
    extensionPath,
  ]);
  if (!extensionEntitlements.includes(`<string>${groupId}</string>`)) {
    throw new Error(`The Finder extension does not claim the ${groupId} App Group.`);
  }
  if (
    !extensionEntitlements.includes(
      `<string>${teamId}.org.getmaestral.maestral.finder-sync</string>`,
    )
  ) {
    throw new Error("The Finder extension has the wrong application identifier.");
  }
  if (!extensionEntitlements.includes("<key>com.apple.security.app-sandbox</key>")) {
    throw new Error("The Finder extension is not sandboxed.");
  }

  const smartSyncController = join(
    appPath,
    "Contents",
    "MacOS",
    "maestral-smart-sync-macos",
  );
  if (!existsSync(smartSyncController)) {
    throw new Error(`The Smart Sync controller is missing: ${smartSyncController}`);
  }
  const controllerSignature = runChecked("codesign", [
    "--display",
    "--verbose=4",
    smartSyncController,
  ]);
  if (!controllerSignature.includes(`TeamIdentifier=${teamId}`)) {
    throw new Error(`The Smart Sync controller is not signed by Apple team ${teamId}.`);
  }
  if (!controllerSignature.includes("Authority=Developer ID Application:")) {
    throw new Error("The Smart Sync controller has no Developer ID Application signature.");
  }
  const controllerEntitlements = runChecked("codesign", [
    "--display",
    "--entitlements",
    "-",
    "--xml",
    smartSyncController,
  ]);
  if (!controllerEntitlements.includes(`<string>${groupId}</string>`)) {
    throw new Error(`The Smart Sync controller does not claim the ${groupId} App Group.`);
  }
  if (controllerEntitlements.includes("<key>com.apple.security.app-sandbox</key>")) {
    throw new Error("The Smart Sync controller must remain outside the App Sandbox.");
  }

  const smartSyncExtension = join(
    appPath,
    "Contents",
    "PlugIns",
    "MaestralSmartSyncFileProvider.appex",
  );
  if (!existsSync(smartSyncExtension)) {
    throw new Error(`The Smart Sync extension is missing: ${smartSyncExtension}`);
  }
  const smartSyncExtensionSignature = runChecked("codesign", [
    "--display",
    "--verbose=4",
    smartSyncExtension,
  ]);
  if (!smartSyncExtensionSignature.includes(`TeamIdentifier=${teamId}`)) {
    throw new Error(`The Smart Sync extension is not signed by Apple team ${teamId}.`);
  }
  if (!smartSyncExtensionSignature.includes("Authority=Developer ID Application:")) {
    throw new Error("The Smart Sync extension has no Developer ID Application signature.");
  }
  const smartSyncExtensionEntitlements = runChecked("codesign", [
    "--display",
    "--entitlements",
    "-",
    "--xml",
    smartSyncExtension,
  ]);
  if (!smartSyncExtensionEntitlements.includes(`<string>${groupId}</string>`)) {
    throw new Error(`The Smart Sync extension does not claim the ${groupId} App Group.`);
  }
  if (
    !smartSyncExtensionEntitlements.includes(
      `<string>${teamId}.org.getmaestral.maestral.file-provider</string>`,
    )
  ) {
    throw new Error("The Smart Sync extension has the wrong application identifier.");
  }
  if (!smartSyncExtensionEntitlements.includes("<key>com.apple.security.app-sandbox</key>")) {
    throw new Error("The Smart Sync extension is not sandboxed.");
  }
}

function runChecked(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `${command} failed with status ${result.status}`);
  }
  return `${result.stdout}\n${result.stderr}`;
}
