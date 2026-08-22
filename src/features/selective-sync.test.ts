import { describe, expect, it } from "vitest";
import { selectionState } from "./selective-sync";

describe("selective sync state", () => {
  it("marks an excluded folder and its descendants", () => {
    expect(selectionState("/Photos", ["/photos"])).toBe("excluded");
    expect(selectionState("/Photos/2026", ["/photos"])).toBe("excluded");
  });

  it("marks a parent with excluded descendants as mixed", () => {
    expect(selectionState("/Photos", ["/photos/old"])).toBe("mixed");
  });

  it("keeps unrelated folders included", () => {
    expect(selectionState("/Work", ["/photos"])).toBe("included");
  });
});
