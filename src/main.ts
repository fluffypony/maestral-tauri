import { MaestralApp } from "./app";
import { TauriDaemonApi, type DaemonApi } from "./api/daemon";
import "./styles.css";

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("The app root is missing");
const appRoot = root;

async function daemonApi(): Promise<DaemonApi> {
  const parameters = new URLSearchParams(window.location.search);
  if (import.meta.env.DEV && parameters.has("demo")) {
    const { MockDaemonApi } = await import("./api/mock");
    const setup = parameters.get("setup");
    const provider = parameters.get("provider");
    return new MockDaemonApi(
      setup === "link" ||
        setup === "encryption" ||
        setup === "folder" ||
        setup === "selective_sync"
        ? setup
        : "complete",
      parameters.has("syncing"),
      parameters.has("missing-root"),
      provider === "google_drive" ? provider : "dropbox",
      parameters.has("encryption"),
      !parameters.has("smart-sync-unavailable"),
    );
  }
  return new TauriDaemonApi();
}

async function main(): Promise<void> {
  const app = new MaestralApp(appRoot, await daemonApi());
  await app.start();
}

void main();
