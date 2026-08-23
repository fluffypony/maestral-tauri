import { describe, expect, it, vi } from "vitest";
import type { SyncIssue } from "../api/contracts";
import { canRetryConfiguredRoot, retryConfiguredRoot } from "./recovery";

const missingRootIssue: SyncIssue = {
  error_type: "NoDropboxDirError",
  title: "Dropbox folder missing",
  message: "Connect the configured drive, then try again.",
  dbx_path: null,
  local_path: null,
  fatal: true,
};

describe("configured Dropbox root recovery", () => {
  it("recognises only a stopped missing-root error", () => {
    expect(canRetryConfiguredRoot(missingRootIssue)).toBe(true);
    expect(canRetryConfiguredRoot({ ...missingRootIssue, fatal: false })).toBe(false);
    expect(
      canRetryConfiguredRoot({ ...missingRootIssue, error_type: "DropboxAuthError" }),
    ).toBe(false);
  });

  it("starts the same configuration before it clears the old error", async () => {
    const calls: string[] = [];
    const api = {
      startSync: vi.fn(async () => {
        calls.push("start");
      }),
      clearFatalErrors: vi.fn(async () => {
        calls.push("clear");
      }),
    };

    await retryConfiguredRoot(api);

    expect(calls).toEqual(["start", "clear"]);
  });

  it("keeps the old error when the configured root is still missing", async () => {
    const api = {
      startSync: vi.fn(async () => {
        throw new Error("Dropbox folder missing");
      }),
      clearFatalErrors: vi.fn(async () => undefined),
    };

    await expect(retryConfiguredRoot(api)).rejects.toThrow("Dropbox folder missing");
    expect(api.clearFatalErrors).not.toHaveBeenCalled();
  });
});
