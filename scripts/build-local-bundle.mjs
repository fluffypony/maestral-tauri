import { spawnSync } from "node:child_process";
import { buildSidecar } from "./build-sidecar.mjs";
import { stageSidecar } from "./stage-sidecar.mjs";

if (process.platform !== "darwin") {
  throw new Error("The local app-bundle command must run on macOS");
}

const { executable, target } = buildSidecar();
await stageSidecar(executable, target);

const localConfig = JSON.stringify({ bundle: { createUpdaterArtifacts: false } });
const result = spawnSync(
  "pnpm",
  ["tauri", "build", "--bundles", "app", "--no-sign", "--config", localConfig],
  { env: process.env, stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`The local app bundle failed with status ${result.status}`);
