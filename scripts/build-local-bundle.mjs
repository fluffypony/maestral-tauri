import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildCryptomatorSidecar } from "./build-cryptomator-sidecar.mjs";
import { buildFinderExtension } from "./build-finder-extension.mjs";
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

if (!["darwin", "linux", "win32"].includes(process.platform)) {
  throw new Error("Local packages support macOS, Linux, and Windows hosts");
}

const signingIdentity = process.env.APPLE_SIGNING_IDENTITY?.trim();
const teamId = process.env.APPLE_TEAM_ID?.trim();
if (process.platform === "darwin" && Boolean(signingIdentity) !== Boolean(teamId)) {
  throw new Error(
    "A signed local Smart Sync build needs both APPLE_SIGNING_IDENTITY and APPLE_TEAM_ID.",
  );
}
if (teamId && !/^[A-Z0-9]{10}$/.test(teamId)) {
  throw new Error("APPLE_TEAM_ID must contain 10 capital letters or digits.");
}

const { executable, target } = buildSidecar({ signingIdentity });
await stageSidecar(executable, target);
const cryptomator = buildCryptomatorSidecar({ signingIdentity, target });
const fileActions =
  process.platform === "win32" ? buildWindowsFileActions({ target }) : null;
const appGroup = teamId ? `${teamId}.org.getmaestral.maestral` : null;
let smartSync = null;
let finderExtension = null;
let temporaryDirectory = null;
if (process.platform === "linux") {
  smartSync = buildSmartSyncAdapter({ target });
} else if (process.platform === "darwin" && signingIdentity && appGroup) {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "maestral-local-bundle-"));
  finderExtension = buildFinderExtension({
    buildDirectory: temporaryDirectory,
    groupId: appGroup,
    signingIdentity,
    target,
  });
  smartSync = buildSmartSyncAdapter({
    groupId: appGroup,
    signingIdentity,
    target,
  });
  const entitlementsPath = join(temporaryDirectory, "Entitlements.plist");
  writeFileSync(entitlementsPath, macosEntitlements(appGroup), { mode: 0o600 });
  smartSync.appEntitlements = entitlementsPath;
}
const fileActionBundle = fileActions?.config.bundle ?? {};
const smartSyncBundle = smartSync?.config.bundle ?? {};
const localConfig = JSON.stringify({
  bundle: {
    createUpdaterArtifacts: false,
    ...smartSyncBundle,
    ...fileActionBundle,
    resources: {
      ...cryptomator.config.bundle.resources,
      ...(smartSync?.config.bundle.resources ?? {}),
      ...(fileActionBundle.resources ?? {}),
    },
    ...(smartSync?.extension
      ? {
          macOS: {
            entitlements: smartSync.appEntitlements,
            files: {
              "PlugIns/MaestralFinderSync.appex": finderExtension,
              "PlugIns/MaestralSmartSyncFileProvider.appex": smartSync.extension,
            },
          },
        }
      : {}),
  },
});
const bundleArgs = process.platform === "darwin" ? ["--bundles", "app"] : [];
const targetArgs = process.env.MAESTRAL_TARGET_TRIPLE?.trim() ? ["--target", target] : [];
const featureArgs = smartSync?.extension ? ["--features", "macos-app-group"] : [];
const signArgs = smartSync?.extension ? [] : ["--no-sign"];
normaliseExistingLinuxMainBinary({
  target: targetArgs.length > 0 ? target : null,
});
try {
  const result = runPnpm(
    [
      "tauri",
      "build",
      ...bundleArgs,
      ...targetArgs,
      ...featureArgs,
      ...signArgs,
      "--config",
      localConfig,
    ],
    {
      env: {
        ...process.env,
        ...cryptomator.bundleEnvironment,
        MAESTRAL_CRYPTOMATOR_LAUNCHER: cryptomator.launcher,
        ...(appGroup ? { MAESTRAL_MACOS_APP_GROUP_ID: appGroup } : {}),
        ...(smartSync
          ? { MAESTRAL_SMART_SYNC_ADAPTER: smartSync.relativePath }
          : {}),
      },
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`The local package build failed with status ${result.status}`);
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
