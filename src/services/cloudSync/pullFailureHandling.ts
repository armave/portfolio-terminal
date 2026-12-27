import { getAppLanguage, translateText } from '../i18n';
import { logSafeDiagnostic } from '../safeDiagnostics';
import { buildCloudSyncFailureDiagnostic, buildCloudSyncStatus } from '../cloudWorkspaceConflictHelpers';
import { recordCloudSyncDiagnostic } from '../cloudSyncDiagnostics';
import { toCloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateInput, CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateSyncRuntimeDependencies, SyncOptions } from '../cloudWorkspaceSyncRuntime';
import type { CloudWorkspaceSyncState } from './sharedState';

export function handleFailedCloudPull(input: {
  error: unknown;
  currentSecret: string;
  state: CloudStateInput | undefined;
  handlers: SyncOptions;
  sharedState: CloudWorkspaceSyncState;
  diagnosticHttpStatus: number | undefined;
  diagnosticObservedRevision: number | undefined;
  isCurrentSession: () => boolean;
  loadSavedState: CloudStateSyncRuntimeDependencies['loadSavedState'];
  showToast: (message: string, type: string) => void;
  logAppMessage: (message: string) => void;
  reportResult?: (success: boolean) => void;
}): CloudStateRecord {
  const { error, currentSecret, state, handlers, sharedState, diagnosticHttpStatus,
    diagnosticObservedRevision, isCurrentSession, loadSavedState, showToast, logAppMessage, reportResult } = input;
  if (!isCurrentSession()) {
    reportResult?.(false);
    return loadSavedState(toCloudStateRecord(state));
  }
  recordCloudSyncDiagnostic(buildCloudSyncFailureDiagnostic({
    operation: 'pull', error, httpStatus: diagnosticHttpStatus, observedRevision: diagnosticObservedRevision
  }));
  handlers.onStatusChange?.(buildCloudSyncStatus(sharedState.cloudStateConflictSecret === currentSecret, true));
  reportResult?.(false);
  logSafeDiagnostic('error', 'cloud-sync', error);
  showToast(translateText('Cloud sync failed', getAppLanguage()), 'error');
  logAppMessage('[KV Cloud Error]: Pull failed; local workspace was preserved.');
  return loadSavedState(toCloudStateRecord(state));
}
