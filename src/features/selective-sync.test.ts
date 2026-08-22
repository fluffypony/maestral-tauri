import { describe, expect, it } from "vitest";
import {
  canonicalSelectionPaths,
  selectionIsInherited,
  selectionState,
  setPathSync,
} from "./selective-sync";

describe("selective sync state", () => {
  it("derives exclude-mode states", () => {
    expect(selectionState("/Photos", "exclude", ["/photos"])).toBe("excluded");
    expect(selectionState("/Photos/2026", "exclude", ["/photos"])).toBe("excluded");
    expect(selectionState("/Photos", "exclude", ["/photos/old"])).toBe("mixed");
    expect(selectionState("/Work", "exclude", ["/photos"])).toBe("included");
  });

  it("derives include-mode states", () => {
    expect(selectionState("/Projects", "include", ["/projects/app"])).toBe("mixed");
    expect(selectionState("/Projects/App", "include", ["/projects/app"])).toBe("included");
    expect(selectionState("/Projects/App/src", "include", ["/projects/app"])).toBe("included");
    expect(selectionState("/Photos", "include", ["/projects/app"])).toBe("excluded");
  });

  it("recognises states inherited from a selected parent", () => {
    expect(selectionIsInherited("/Photos/Raw", ["/photos"])).toBe(true);
    expect(selectionIsInherited("/Photos", ["/photos"])).toBe(false);
  });

  it("updates the complete exclude-mode path set in one value", () => {
    expect(setPathSync("exclude", ["/archive"], "/Photos", false)).toEqual([
      "/archive",
      "/photos",
    ]);
    expect(setPathSync("exclude", ["/photos/raw"], "/Photos", true)).toEqual([]);
  });

  it("updates the complete include-mode path set in one value", () => {
    expect(setPathSync("include", ["/projects/app"], "/Photos", true)).toEqual([
      "/photos",
      "/projects/app",
    ]);
    expect(setPathSync("include", ["/projects/app"], "/Projects", true)).toEqual([
      "/projects",
    ]);
  });

  it("supports explicit all and none root selections", () => {
    expect(selectionState("/Photos", "include", ["/"])).toBe("included");
    expect(selectionState("/Photos", "exclude", ["/"])).toBe("excluded");
    expect(setPathSync("include", ["/"], "/Photos", false)).toEqual(["/"]);
  });

  it("removes redundant descendants and normalises paths", () => {
    expect(canonicalSelectionPaths(["/Photos/Raw/", "/photos", "/Work"])).toEqual([
      "/photos",
      "/work",
    ]);
  });
});
