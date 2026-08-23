export type TrayIconTheme = "system" | "light" | "dark";

export const DEFAULT_TRAY_ICON_THEME: TrayIconTheme = "system";
export const TRAY_ICON_THEME_STORAGE_KEY = "maestral.tray-icon-theme";

interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function parseTrayIconTheme(value: unknown): TrayIconTheme {
  return value === "light" || value === "dark" ? value : DEFAULT_TRAY_ICON_THEME;
}

export function readTrayIconTheme(storage: ThemeStorage): TrayIconTheme {
  try {
    return parseTrayIconTheme(storage.getItem(TRAY_ICON_THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_TRAY_ICON_THEME;
  }
}

export function writeTrayIconTheme(
  storage: ThemeStorage,
  theme: TrayIconTheme,
): boolean {
  try {
    storage.setItem(TRAY_ICON_THEME_STORAGE_KEY, theme);
    return true;
  } catch {
    return false;
  }
}
