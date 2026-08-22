export function formatBytes(bytes: number, zeroLabel = "No limit"): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return zeroLabel;
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1000)), units.length - 1);
  const scaled = bytes / 1000 ** unitIndex;
  const digits = scaled >= 10 || unitIndex === 0 ? 0 : 1;
  return `${scaled.toFixed(digits)} ${units[unitIndex]}`;
}

export function formatRate(bytesPerSecond: number): string {
  return bytesPerSecond <= 0 ? "No limit" : `${formatBytes(bytesPerSecond, "0 B")}/s`;
}

export function formatRelativeTime(timestampSeconds: number, now = Date.now()): string {
  if (!timestampSeconds) return "Just now";
  const elapsed = Math.max(0, Math.floor(now / 1000 - timestampSeconds));
  if (elapsed < 45) return "Just now";
  if (elapsed < 120) return "1 minute ago";
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)} minutes ago`;
  if (elapsed < 7200) return "1 hour ago";
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)} hours ago`;
  if (elapsed < 172800) return "Yesterday";
  return `${Math.floor(elapsed / 86400)} days ago`;
}

export function basename(path: string): string {
  const normalised = path.replaceAll("\\", "/").replace(/\/$/, "");
  return normalised.split("/").pop() || "Dropbox";
}

export function usagePercent(used: number, allocated: number): number {
  if (allocated <= 0) return 0;
  return Math.max(0, Math.min(100, (used / allocated) * 100));
}
