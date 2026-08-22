import type { SyncEvent } from "../api/contracts";

const completedStatuses = new Set(["done", "synced", "skipped"]);

export interface ActiveSyncSummary {
  itemCount: number;
  remainingBytes: number;
}

export function isCompletedSyncEvent(event: SyncEvent): boolean {
  return completedStatuses.has(event.status.toLowerCase());
}

export function deriveActiveSync(events: SyncEvent[]): ActiveSyncSummary {
  return events.reduce<ActiveSyncSummary>(
    (summary, event) => {
      if (isCompletedSyncEvent(event)) return summary;
      summary.itemCount += 1;
      summary.remainingBytes += Math.max(0, event.size - event.completed);
      return summary;
    },
    { itemCount: 0, remainingBytes: 0 },
  );
}

export function latestCompletedSyncTime(events: SyncEvent[]): number | null {
  let latest: number | null = null;
  for (const event of events) {
    if (!isCompletedSyncEvent(event) || event.sync_time <= 0) continue;
    latest = Math.max(latest ?? 0, event.sync_time);
  }
  return latest;
}
