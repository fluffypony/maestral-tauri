import type { SyncIssue } from "../api/contracts";
import type { DaemonApi } from "../api/daemon";

export function canRetryConfiguredRoot(issue: SyncIssue): boolean {
  return issue.fatal && issue.error_type === "NoDropboxDirError";
}

export async function retryConfiguredRoot(
  api: Pick<DaemonApi, "startSync" | "clearFatalErrors">,
): Promise<void> {
  await api.startSync();
  await api.clearFatalErrors();
}
