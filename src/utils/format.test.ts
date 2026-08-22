import { describe, expect, it } from "vitest";
import { basename, formatBytes, formatRelativeTime, usagePercent } from "./format";

describe("format utilities", () => {
  it("formats sizes and limits", () => {
    expect(formatBytes(0)).toBe("No limit");
    expect(formatBytes(1_500_000)).toBe("1.5 MB");
  });

  it("formats paths from each desktop platform", () => {
    expect(basename("/Dropbox/Notes.txt")).toBe("Notes.txt");
    expect(basename("C:\\Dropbox\\Notes.txt")).toBe("Notes.txt");
  });

  it("bounds space use and reports relative time", () => {
    expect(usagePercent(150, 100)).toBe(100);
    expect(formatRelativeTime(970, 1_000_000)).toBe("Just now");
    expect(formatRelativeTime(930, 1_000_000)).toBe("1 minute ago");
    expect(formatRelativeTime(880, 1_000_000)).toBe("2 minutes ago");
  });
});
