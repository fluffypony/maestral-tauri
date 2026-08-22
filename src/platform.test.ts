import { describe, expect, it } from "vitest";
import { parseDaemonSidecarExit } from "./platform";

describe("daemon sidecar exit events", () => {
  it("accepts the Rust event shape for the reconnect path", () => {
    expect(parseDaemonSidecarExit({ config_name: "maestral", code: 1 })).toEqual({
      config_name: "maestral",
      code: 1,
    });
    expect(parseDaemonSidecarExit({ config_name: "maestral", code: null })).toEqual({
      config_name: "maestral",
      code: null,
    });
  });

  it("rejects malformed exit events", () => {
    expect(parseDaemonSidecarExit({ config_name: 1, code: null })).toBeNull();
    expect(parseDaemonSidecarExit({ config_name: "maestral", code: "1" })).toBeNull();
  });
});
