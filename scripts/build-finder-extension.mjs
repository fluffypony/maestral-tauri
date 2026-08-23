import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function macosArchitecture(target, hostArchitecture = process.arch) {
  if (!target) {
    if (hostArchitecture === "arm64") return "arm64";
    if (hostArchitecture === "x64") return "x86_64";
    throw new Error(`Finder extension builds do not support ${hostArchitecture} hosts.`);
  }
  if (target === "aarch64-apple-darwin") return "arm64";
  if (target === "x86_64-apple-darwin") return "x86_64";
  throw new Error(`Finder extension builds do not support the ${target} target.`);
}

export function buildFinderExtension({
  buildDirectory,
  groupId,
  signingIdentity,
  target,
  sourceDirectory = process.env.MAESTRAL_FILE_ACTIONS_DIR?.trim()
    ? resolve(process.env.MAESTRAL_FILE_ACTIONS_DIR)
    : resolve("..", "maestral-file-actions"),
}) {
  if (process.platform !== "darwin") {
    throw new Error("The Finder extension must build on macOS.");
  }
  if (!buildDirectory || !groupId || !signingIdentity) {
    throw new Error("The Finder extension build settings are incomplete.");
  }
  const groupMatch = /^([A-Z0-9]{10})\.org\.getmaestral\.maestral$/.exec(groupId);
  if (!groupMatch) {
    throw new Error("The Finder extension App Group is invalid.");
  }
  const teamId = groupMatch[1];
  const project = join(sourceDirectory, "macos", "MaestralFinderSync.xcodeproj");
  if (!existsSync(project)) {
    throw new Error(`The Finder extension project is missing: ${project}`);
  }

  const derivedData = join(buildDirectory, "finder-derived-data");
  mkdirSync(derivedData, { recursive: true, mode: 0o700 });
  const architecture = macosArchitecture(target);
  runChecked("xcodebuild", [
    "build",
    "-quiet",
    "-project",
    project,
    "-scheme",
    "MaestralFinderSync",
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
  ]);

  const extensionPath = join(
    derivedData,
    "Build",
    "Products",
    "Release",
    "MaestralFinderSync.appex",
  );
  if (!existsSync(extensionPath)) {
    throw new Error(`The Finder extension build is missing: ${extensionPath}`);
  }
  const configuredGroup = runChecked("/usr/libexec/PlistBuddy", [
    "-c",
    "Print:MaestralAppGroupId",
    join(extensionPath, "Contents", "Info.plist"),
  ]).trim();
  if (configuredGroup !== groupId) {
    throw new Error(`The Finder extension uses the wrong App Group: ${configuredGroup}`);
  }
  const architectures = runChecked("lipo", [
    "-archs",
    join(extensionPath, "Contents", "MacOS", "MaestralFinderSync"),
  ])
    .trim()
    .split(/\s+/);
  if (architectures.length !== 1 || architectures[0] !== architecture) {
    throw new Error(`The Finder extension architecture is ${architectures.join(", ")}.`);
  }

  const entitlementsPath = join(buildDirectory, "FinderEntitlements.plist");
  writeFileSync(entitlementsPath, finderEntitlements(groupId), { mode: 0o600 });
  runChecked("codesign", [
    "--force",
    "--timestamp",
    "--options",
    "runtime",
    "--entitlements",
    entitlementsPath,
    "--sign",
    signingIdentity,
    extensionPath,
  ]);
  runChecked("codesign", ["--verify", "--strict", "--verbose=2", extensionPath]);
  const signature = runChecked("codesign", ["--display", "--verbose=4", extensionPath]);
  if (!signature.includes(`TeamIdentifier=${teamId}`)) {
    throw new Error(`The Finder extension is not signed by Apple team ${teamId}.`);
  }
  const entitlements = runChecked("codesign", [
    "--display",
    "--entitlements",
    "-",
    "--xml",
    extensionPath,
  ]);
  for (const required of [
    `<string>${teamId}.org.getmaestral.maestral.finder-sync</string>`,
    "<key>com.apple.security.app-sandbox</key>",
    `<string>${groupId}</string>`,
  ]) {
    if (!entitlements.includes(required)) {
      throw new Error("The Finder extension signature has incomplete entitlements.");
    }
  }
  return extensionPath;
}

export function finderEntitlements(groupId) {
  const teamId = groupId.split(".", 1)[0];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.application-identifier</key>
  <string>${teamId}.org.getmaestral.maestral.finder-sync</string>
  <key>com.apple.security.app-sandbox</key>
  <true/>
  <key>com.apple.security.application-groups</key>
  <array>
    <string>${groupId}</string>
  </array>
</dict>
</plist>
`;
}

function runChecked(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || `${command} failed with status ${result.status}`,
    );
  }
  return `${result.stdout}\n${result.stderr}`;
}
