import { buildSidecar } from "./build-sidecar.mjs";
import { runPnpm } from "./run-pnpm.mjs";
import { stageSidecar } from "./stage-sidecar.mjs";

if (!["darwin", "linux", "win32"].includes(process.platform)) {
  throw new Error("Local packages support macOS, Linux, and Windows hosts");
}

const { executable, target } = buildSidecar();
await stageSidecar(executable, target);

const localConfig = JSON.stringify({ bundle: { createUpdaterArtifacts: false } });
const bundleArgs = process.platform === "darwin" ? ["--bundles", "app"] : [];
const targetArgs = process.env.MAESTRAL_TARGET_TRIPLE?.trim() ? ["--target", target] : [];
const result = runPnpm(
  ["tauri", "build", ...bundleArgs, ...targetArgs, "--no-sign", "--config", localConfig],
  { env: process.env, stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`The local package build failed with status ${result.status}`);
