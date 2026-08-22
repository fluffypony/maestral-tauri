import { describe, expect, it } from "vitest";
import type { SyncEvent } from "../api/contracts";
import { deriveActiveSync, latestCompletedSyncTime } from "./activity";

function event(status: string, size: number, completed: number, syncTime: number): SyncEvent {
  return {
    id: syncTime,
    dbx_path: `/item-${syncTime}`,
    local_path: `/Dropbox/item-${syncTime}`,
    direction: "down",
    item_type: "file",
    change_type: "modified",
    status,
    size,
    completed,
    sync_time: syncTime,
    change_time: null,
  };
}

describe("activity status derivation", () => {
  it("counts non-complete items and sums their remaining bytes", () => {
    const summary = deriveActiveSync([
      event("syncing", 1_000, 250, 10),
      event("queued", 2_000, 500, 20),
      event("done", 9_000, 9_000, 30),
      event("syncing", 100, 200, 40),
    ]);

    expect(summary).toEqual({ itemCount: 3, remainingBytes: 2_250 });
  });

  it("returns the latest completed sync time", () => {
    const latest = latestCompletedSyncTime([
      event("done", 1, 1, 30),
      event("syncing", 1, 0, 90),
      event("synced", 1, 1, 70),
      event("skipped", 1, 0, 50),
    ]);

    expect(latest).toBe(70);
    expect(latestCompletedSyncTime([event("queued", 1, 0, 80)])).toBeNull();
  });
});
