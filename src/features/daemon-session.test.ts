import { describe, expect, it } from "vitest";
import { EventCursorTracker } from "./daemon-session";

describe("daemon event cursor", () => {
  it("starts a restarted daemon with a null cursor", () => {
    const cursor = new EventCursorTracker();
    cursor.advance(42);
    expect(cursor.current).toBe(42);

    cursor.reset();
    expect(cursor.current).toBeNull();

    cursor.advance(1);
    expect(cursor.current).toBe(1);
  });
});
