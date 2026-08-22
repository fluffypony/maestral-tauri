import { describe, expect, it } from "vitest";
import type { SharedLink } from "../api/contracts";
import {
  actionItemName,
  linkText,
  parseFileActionRequest,
  stopSyncPlan,
  usableDirectLink,
} from "./file-actions";

const requestId = "d9428888-122b-4f94-8f4f-4b80f0b98811";

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    requestId,
    action: "copy_link",
    provider: "dropbox",
    configName: "maestral",
    items: [
      {
        localPath: "/Users/avery/Dropbox (Maestral)/Résumé.txt",
        providerPath: "/Résumé.txt",
      },
    ],
    ...overrides,
  };
}

function link(path: string, expires: string | null = null): SharedLink {
  return {
    url: `https://www.dropbox.com/scl/fi/test${path}`,
    name: path.split("/").at(-1) || "Dropbox",
    path_lower: path.toLowerCase(),
    expires,
    audience: "public",
    access_level: "viewer",
  };
}

describe("file-action contract", () => {
  it("accepts Unicode, Windows drive, and UNC selections", () => {
    expect(parseFileActionRequest(request()).items[0]?.providerPath).toBe("/Résumé.txt");
    expect(
      parseFileActionRequest(
        request({
          items: [{ localPath: "C:\\Dropbox\\Résumé.txt", providerPath: "/Résumé.txt" }],
        }),
      ).items[0]?.localPath,
    ).toBe("C:\\Dropbox\\Résumé.txt");
    expect(
      parseFileActionRequest(
        request({
          items: [
            {
              localPath: "\\\\server\\share\\Dropbox\\Résumé.txt",
              providerPath: "/Résumé.txt",
            },
          ],
        }),
      ).items[0]?.providerPath,
    ).toBe("/Résumé.txt");
  });

  it.each([
    request({ requestId: "not-a-uuid" }),
    request({ action: "delete" }),
    request({ items: [] }),
    request({ items: [{ localPath: "relative/file", providerPath: "/file" }] }),
    request({ items: [{ localPath: "/safe/file", providerPath: "/safe/../file" }] }),
    { ...request(), extra: true },
  ])("rejects malformed or expanded requests", (value) => {
    expect(() => parseFileActionRequest(value)).toThrow();
  });

  it("rejects duplicate exact provider items", () => {
    expect(() =>
      parseFileActionRequest(
        request({
          items: [
            { localPath: "/root/Notes.txt", providerPath: "/Notes.txt" },
            { localPath: "/root/notes.txt", providerPath: "/notes.txt" },
          ],
        }),
      ),
    ).toThrow(/duplicate/);
  });

  it("uses a platform-neutral item name", () => {
    expect(
      actionItemName({ localPath: "C:\\Dropbox\\Notes.txt", providerPath: "/Notes.txt" }),
    ).toBe("Notes.txt");
  });
});

describe("direct shared links", () => {
  it("matches only the exact path and skips expired links", () => {
    const links = [
      link("/Projects"),
      link("/Projects/Notes.txt", "2025-01-01T00:00:00Z"),
      link("/Projects/Notes.txt", "2027-01-01T00:00:00Z"),
    ];

    expect(usableDirectLink(links, "/Projects/Notes.txt", Date.parse("2026-01-01"))).toBe(
      links[2],
    );
    expect(usableDirectLink([links[0]!], "/Projects/Notes.txt")).toBeNull();
  });

  it("copies multiple exact links on separate lines", () => {
    expect(linkText([link("/One"), link("/Two")])).toBe(
      "https://www.dropbox.com/scl/fi/test/One\nhttps://www.dropbox.com/scl/fi/test/Two",
    );
  });
});

describe("Stop syncing plans", () => {
  it("adds exact exclusions as one full exclude-mode write", () => {
    expect(stopSyncPlan("exclude", ["/Archive"], ["/Photos", "/Notes"])).toEqual({
      kind: "apply",
      mode: "exclude",
      paths: ["/archive", "/notes", "/photos"],
    });
  });

  it("removes exact include-mode selections as one full write", () => {
    expect(
      stopSyncPlan("include", ["/Projects/App", "/Notes"], ["/Projects/App"]),
    ).toEqual({ kind: "apply", mode: "include", paths: ["/notes"] });
  });

  it("opens Choose folders when an include-mode parent owns the selection", () => {
    expect(stopSyncPlan("include", ["/Projects"], ["/Projects/App"])).toMatchObject({
      kind: "choose",
    });
  });

  it("can stop a mixed include-mode subtree without changing its siblings", () => {
    expect(
      stopSyncPlan(
        "include",
        ["/Projects/App", "/Projects/Docs", "/Notes"],
        ["/Projects"],
      ),
    ).toEqual({ kind: "apply", mode: "include", paths: ["/notes"] });
  });

  it("does not write excluded items and sends root changes to Choose folders", () => {
    const statuses = new Map([["/photos", "excluded" as const]]);
    expect(stopSyncPlan("exclude", ["/Photos"], ["/Photos"], statuses)).toEqual({
      kind: "unchanged",
    });
    expect(stopSyncPlan("exclude", [], ["/"])).toMatchObject({ kind: "choose" });
  });
});
