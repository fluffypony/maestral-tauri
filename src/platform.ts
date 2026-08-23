import { getVersion } from "@tauri-apps/api/app";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { open } from "@tauri-apps/plugin-dialog";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import {
  parseFileActionRequest,
  type FileActionRequest,
  type FileActionRootRegistration,
} from "./features/file-actions";
import type { TrayIconTheme } from "./features/tray-theme";

let pendingUpdate: Update | null = null;

export interface UpdateInfo {
  version: string;
  date: string | null;
  body: string | null;
}

export interface DaemonSidecarExit {
  config_name: string;
  code: number | null;
}

export async function appVersion(): Promise<string> {
  return isTauri() ? getVersion() : "0.1.0-dev";
}

export async function chooseFolder(defaultPath?: string): Promise<string | null> {
  if (!isTauri()) return null;
  const result = await open({ directory: true, multiple: false, defaultPath });
  return typeof result === "string" ? result : null;
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauri()) await openUrl(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

export async function revealPath(path: string): Promise<void> {
  if (isTauri()) await openPath(path);
}

export async function autostartEnabled(): Promise<boolean> {
  return isTauri() ? isEnabled() : false;
}

export async function setAutostart(enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  await (enabled ? enable() : disable());
}

export async function setTrayIconTheme(theme: TrayIconTheme): Promise<void> {
  if (!isTauri()) return;
  await invoke("set_tray_icon_theme", { theme });
}

export async function notificationPermission(): Promise<boolean> {
  return isTauri() ? isPermissionGranted() : false;
}

export async function requestNotificationPermission(): Promise<boolean> {
  if (!isTauri()) return false;
  return (await requestPermission()) === "granted";
}

export function notify(title: string, body: string): void {
  if (isTauri()) sendNotification({ title, body });
}

export async function checkAppUpdate(): Promise<UpdateInfo | null> {
  if (!isTauri()) return null;
  pendingUpdate = await check();
  if (!pendingUpdate) return null;
  return {
    version: pendingUpdate.version,
    date: pendingUpdate.date ?? null,
    body: pendingUpdate.body ?? null,
  };
}

export async function installAppUpdate(
  configName: string,
  onProgress: (downloaded: number, total: number | null) => void,
): Promise<void> {
  if (!pendingUpdate) throw new Error("Check for an update first");
  let downloaded = 0;
  let total: number | null = null;
  await pendingUpdate.download((event) => {
    if (event.event === "Started") total = event.data.contentLength ?? null;
    if (event.event === "Progress") downloaded += event.data.chunkLength;
    onProgress(downloaded, total);
  });
  await invoke("shutdown_daemon_for_update", { configName });
  await pendingUpdate.install();
  await relaunch();
}

export async function listenForTrayActions(
  handler: (action: string) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => undefined;
  return listen<string>("tray-action", (event) => handler(event.payload));
}

export function parseDaemonSidecarExit(value: unknown): DaemonSidecarExit | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.config_name !== "string") return null;
  if (raw.code !== null && typeof raw.code !== "number") return null;
  return { config_name: raw.config_name, code: raw.code as number | null };
}

export async function listenForDaemonExit(
  handler: (event: DaemonSidecarExit) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => undefined;
  return listen<unknown>("daemon-sidecar-exit", (event) => {
    const exit = parseDaemonSidecarExit(event.payload);
    if (exit) handler(exit);
  });
}

export async function listenForFileActions(
  handler: (request: FileActionRequest) => void,
  onError: (error: unknown) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    const listener = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      try {
        handler(parseFileActionRequest(event.detail));
      } catch {
        // Browser demo events are an untrusted test interface. Ignore malformed values.
      }
    };
    window.addEventListener("maestral:file-action", listener);
    return () => window.removeEventListener("maestral:file-action", listener);
  }

  const drain = async () => {
    const values = await invoke<unknown[]>("take_file_actions");
    for (const value of values) handler(parseFileActionRequest(value));
  };
  const unlisten = await listen("file-action-ready", () => void drain().catch(onError));
  await drain();
  return unlisten;
}

export async function registerFileActionRoot(
  registration: FileActionRootRegistration,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("register_file_action_root", { registration });
}

export async function unregisterFileActionRoot(rootId: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("unregister_file_action_root", { rootId });
}

export async function showMainWindow(): Promise<void> {
  if (isTauri()) await invoke("show_main_window");
}

export async function copyText(text: string): Promise<void> {
  if (isTauri()) {
    await writeText(text);
    return;
  }
  if (!navigator.clipboard?.writeText) {
    throw new Error("The clipboard is not available");
  }
  await navigator.clipboard.writeText(text);
}

export async function shareText(
  title: string,
  text: string,
): Promise<"shared" | "copied" | "cancelled"> {
  if (navigator.share) {
    try {
      await navigator.share({ title, text });
      return "shared";
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
      throw error;
    }
  }
  await copyText(text);
  return "copied";
}
