import { describe, expect, it } from "vitest";
import type { SharedLink } from "../api/contracts";
import {
  actionItemName,
  dropboxAccountRole,
  dropboxViewUrl,
  FileActionRootCoordinator,
  linkText,
  parseFileActionRequest,
  stopSyncPlan,
  usableDirectLink,
} from "./file-actions";

const registration = {
  rootId: "dropbox:maestral",
  provider: "dropbox",
  configName: "maestral",
  localPath: "/Users/avery/Dropbox (Maestral)",
  ignoreSymlinks: false,
};

describe("file action root coordination", () => {
  it("does not touch the mailbox before a root is registered", async () => {
    const calls: string[] = [];
    const roots = new FileActionRootCoordinator(
      async () => {
        calls.push("register");
      },
      async () => {
        calls.push("unregister");
      },
    );

    await roots.sync(null);

    expect(calls).toEqual([]);
  });

  it("serialises registration and removal", async () => {
    const calls: string[] = [];
    const roots = new FileActionRootCoordinator(
      async (root) => {
        calls.push(`register:${root.rootId}`);
      },
      async (rootId) => {
        calls.push(`unregister:${rootId}`);
      },
    );

    const added = roots.sync(registration);
    const removed = roots.sync(null);
    await Promise.all([added, removed]);

    expect(calls).toEqual([
      "register:dropbox:maestral",
      "unregister:dropbox:maestral",
    ]);
  });

  it("recovers after a failed update", async () => {
    let attempts = 0;
    const roots = new FileActionRootCoordinator(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("unavailable");
      },
      async () => undefined,
    );

    await expect(roots.sync(registration)).rejects.toThrow("unavailable");
    await expect(roots.sync(registration)).resolves.toBeUndefined();
    expect(attempts).toBe(2);
  });

  it("removes an old root before it registers a replacement", async () => {
    const calls: string[] = [];
    const roots = new FileActionRootCoordinator(
      async (root) => {
        calls.push(`register:${root.rootId}`);
      },
      async (rootId) => {
        calls.push(`unregister:${rootId}`);
      },
    );

    await roots.sync(registration);
    await roots.sync({ ...registration, rootId: "dropbox:personal" });

    expect(calls).toEqual([
      "register:dropbox:maestral",
      "unregister:dropbox:maestral",
      "register:dropbox:personal",
    ]);
  });
});

const requestId = "d9428888-122b-4f94-8f4f-4b80f0b98811";
const defaultItem = {
  localPath: "/Users/avery/Dropbox (Maestral)/Résumé.txt",
  providerPath: "/Résumé.txt",
  isDirectory: false,
};

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    requestId,
    action: "copy_link",
    provider: "dropbox",
    configName: "maestral",
    items: [defaultItem],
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
          items: [
            {
              localPath: "C:\\Dropbox\\Résumé.txt",
              providerPath: "/Résumé.txt",
              isDirectory: false,
            },
          ],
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
              isDirectory: false,
            },
          ],
        }),
      ).items[0]?.providerPath,
    ).toBe("/Résumé.txt");
  });

  it.each([
    request({ version: 1 }),
    request({ requestId: "not-a-uuid" }),
    request({ action: "delete" }),
    request({ items: [] }),
    request({
      items: [{ localPath: "relative/file", providerPath: "/file", isDirectory: false }],
    }),
    request({
      items: [
        { localPath: "/safe/file", providerPath: "/safe/../file", isDirectory: false },
      ],
    }),
    request({
      items: [
        { localPath: "/safe/file", providerPath: "/safe/file", isDirectory: "false" },
      ],
    }),
    { ...request(), extra: true },
  ])("rejects malformed or expanded requests", (value) => {
    expect(() => parseFileActionRequest(value)).toThrow();
  });

  it("rejects duplicate exact provider items", () => {
    expect(() =>
      parseFileActionRequest(
        request({
          items: [
            { localPath: "/root/Notes.txt", providerPath: "/Notes.txt", isDirectory: false },
            { localPath: "/root/notes.txt", providerPath: "/notes.txt", isDirectory: false },
          ],
        }),
      ),
    ).toThrow(/duplicate/);
  });

  it("uses a platform-neutral item name", () => {
    expect(
      actionItemName({
        localPath: "C:\\Dropbox\\Notes.txt",
        providerPath: "/Notes.txt",
        isDirectory: false,
      }),
    ).toBe("Notes.txt");
  });

  it("accepts one Dropbox view request and rejects other roots or selections", () => {
    expect(parseFileActionRequest(request({ action: "view_on_dropbox" })).action).toBe(
      "view_on_dropbox",
    );
    expect(() =>
      parseFileActionRequest(
        request({ action: "view_on_dropbox", provider: "google_drive" }),
      ),
    ).toThrow(/one Dropbox item/);
    expect(() =>
      parseFileActionRequest(
        request({
          action: "view_on_dropbox",
          items: [
            defaultItem,
            {
              localPath: "/Users/avery/Dropbox (Maestral)/Other.txt",
              providerPath: "/Other.txt",
              isDirectory: false,
            },
          ],
        }),
      ),
    ).toThrow(/one Dropbox item/);
  });
});

describe("Dropbox view URLs", () => {
  it("selects the Dropbox browser role from the account type", () => {
    expect(dropboxAccountRole("basic")).toBe("personal");
    expect(dropboxAccountRole("pro")).toBe("personal");
    expect(dropboxAccountRole("business")).toBe("work");
    expect(() => dropboxAccountRole("other")).toThrow(/role/);
  });

  it("opens the Dropbox home for the provider root", () => {
    expect(dropboxViewUrl("/", true, "personal")).toBe(
      "https://www.dropbox.com/home?role=personal",
    );
    expect(dropboxViewUrl("/", false, "work")).toBe(
      "https://www.dropbox.com/home?role=work",
    );
  });

  it("encodes each directory path component", () => {
    expect(dropboxViewUrl("/Projects/Q1 plans", true, "work")).toBe(
      "https://www.dropbox.com/home/Projects/Q1%20plans?role=work",
    );
  });

  it("opens and fully encodes a file preview path", () => {
    expect(dropboxViewUrl("/Résumés/50% #1's.txt", false, "personal")).toBe(
      "https://www.dropbox.com/preview/R%C3%A9sum%C3%A9s/50%25%20%231%27s.txt?role=personal",
    );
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
