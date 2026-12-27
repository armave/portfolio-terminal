import { areCloudStatePayloadsEqual, resolveCloudWorkspaceConflict } from '../cloudWorkspaceConflictHelpers';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateSyncRuntimeDependencies, SyncOptions } from '../cloudWorkspaceSyncRuntime';

export function reconcilePulledCloudState(
  baseline: CloudStateRecord | null,
  latestLocalSnapshot: CloudStateRecord | null,
  remoteSnapshot: CloudStateRecord
): { state: CloudStateRecord; preservedLocalChanges: boolean } | null {
  if (!baseline) return { state: remoteSnapshot, preservedLocalChanges: false };
  if (!latestLocalSnapshot) return null;
  const merged = resolveCloudWorkspaceConflict(baseline, latestLocalSnapshot, remoteSnapshot);
  if (!merged) return null;
  return { state: merged, preservedLocalChanges: !areCloudStatePayloadsEqual(merged, remoteSnapshot) };
}

/** Keep the validated application callback as the local commit boundary. */
export async function applyPulledCloudState(input: {
  state: CloudStateRecord;
  handlers: SyncOptions;
  saveState: CloudStateSyncRuntimeDependencies['saveState'];
  isCurrentSession: () => boolean;
  onApplyFailure: (error: unknown) => void;
}): Promise<boolean> {
  const { state, handlers, saveState, isCurrentSession, onApplyFailure } = input;
  if (typeof handlers.pullCloudAndRewriteLocal === 'function') {
    try {
      if (handlers.cloudAuthoritative === true) {
        await handlers.pullCloudAndRewriteLocal(state, handlers.replaceLocalState === true, true, isCurrentSession);
      } else {
        await handlers.pullCloudAndRewriteLocal(state, handlers.replaceLocalState === true);
      }
    } catch (error: unknown) {
      onApplyFailure(error);
      throw error;
    }
  } else if (!saveState(state)) {
    throw new Error('Cloud state was downloaded but could not be saved to this device. Check browser storage availability and free space, then retry.');
  }
  return isCurrentSession();
}
