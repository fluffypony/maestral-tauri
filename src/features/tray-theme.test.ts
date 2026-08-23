import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRAY_ICON_THEME,
  readTrayIconTheme,
  TRAY_ICON_THEME_STORAGE_KEY,
  writeTrayIconTheme,
} from "./tray-theme";

describe("tray icon theme storage", () => {
  it("accepts only the supported themes", () => {
    const storage = {
      getItem: () => "dark",
      setItem: () => undefined,
    };
    expect(readTrayIconTheme(storage)).toBe("dark");
    expect(readTrayIconTheme({ ...storage, getItem: () => "purple" })).toBe(
      DEFAULT_TRAY_ICON_THEME,
    );
  });

  it("stores the selected theme", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };

    expect(writeTrayIconTheme(storage, "light")).toBe(true);
    expect(values.get(TRAY_ICON_THEME_STORAGE_KEY)).toBe("light");
    expect(readTrayIconTheme(storage)).toBe("light");
  });

  it("fails closed when storage is unavailable", () => {
    const storage = {
      getItem: () => {
        throw new Error("unavailable");
      },
      setItem: () => {
        throw new Error("unavailable");
      },
    };

    expect(readTrayIconTheme(storage)).toBe(DEFAULT_TRAY_ICON_THEME);
    expect(writeTrayIconTheme(storage, "dark")).toBe(false);
  });
});
