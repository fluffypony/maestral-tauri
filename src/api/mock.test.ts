import { describe, expect, it } from "vitest";
import { MockDaemonApi } from "./mock";

describe("mock daemon selective sync", () => {
  it("replaces the mode and complete path set atomically", async () => {
    const daemon = new MockDaemonApi();

    await daemon.setSelectiveSync("include", ["/Projects/App", "/Projects/App/src", "/Notes"]);

    const snapshot = await daemon.snapshot();
    expect(snapshot.selective_sync_mode).toBe("include");
    expect(snapshot.selective_sync_paths).toEqual(["/notes", "/projects/app"]);
    await expect(daemon.selectiveSyncStatus("/Projects")).resolves.toBe("partially included");
    await expect(daemon.selectiveSyncStatus("/Projects/App")).resolves.toBe("included");
    await expect(daemon.selectiveSyncStatus("/Photos")).resolves.toBe("excluded");
  });

  it("sets the symlink policy as a Boolean property", async () => {
    const daemon = new MockDaemonApi();

    await daemon.setProperty("ignore_symlinks", true);

    expect((await daemon.snapshot()).ignore_symlinks).toBe(true);
  });
});
