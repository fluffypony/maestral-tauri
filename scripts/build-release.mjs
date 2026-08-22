import { spawnSync } from "node:child_process";
import { buildSidecar } from "./build-sidecar.mjs";
import { stageSidecar } from "./stage-sidecar.mjs";

const targetFlag = process.argv.indexOf("--target");
const target = targetFlag >= 0 ? process.argv[targetFlag + 1] : process.env.MAESTRAL_TARGET_TRIPLE;
const required = ["MAESTRAL_UPDATER_PUBLIC_KEY", "TAURI_SIGNING_PRIVATE_KEY"];
const missing = required.filter((name) => !process.env[name]?.trim());
if (missing.length > 0) {
  throw new Error(`Release build cannot start. Set: ${missing.join(", ")}`);
}

if (process.platform === "darwin") {
  if (!process.env.APPLE_SIGNING_IDENTITY?.trim()) {
    throw new Error("Release build cannot start. Set APPLE_SIGNING_IDENTITY.");
  }
  const apiCredentials = ["APPLE_API_ISSUER", "APPLE_API_KEY", "APPLE_API_KEY_PATH"];
  const idCredentials = ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"];
  const hasApiCredentials = apiCredentials.every((name) => process.env[name]?.trim());
  const hasIdCredentials = idCredentials.every((name) => process.env[name]?.trim());
  if (!hasApiCredentials && !hasIdCredentials) {
    throw new Error(
      `Release build cannot start. Set either ${apiCredentials.join(", ")} or ${idCredentials.join(", ")} for notarisation.`,
    );
  }
}

if (!["darwin", "linux", "win32"].includes(process.platform)) {
  throw new Error("Release sidecar builds support macOS, Linux, and Windows hosts");
}

const sidecar = buildSidecar({ target });
await stageSidecar(sidecar.executable, sidecar.target);
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const result = spawnSync(pnpm, ["tauri", "build", ...process.argv.slice(2)], {
  env: process.env,
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
