import { getAppLanguage, translateText } from '../i18n';
import { logSafeDiagnostic } from '../safeDiagnostics';
import { buildCloudSyncStatus } from '../cloudWorkspaceConflictHelpers';
import { recordCloudSyncDiagnostic } from '../cloudSyncDiagnostics';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateSyncRuntimeDependencies, SyncOptions } from '../cloudWorkspaceSyncRuntime';
import type { CloudSnapshotCache } from './snapshotCache';
import type { CloudWorkspaceSyncState } from './sharedState';
import type { CloudPullRuntimeContext } from './types';

export async function finalizeSuccessfulCloudPull(input: {
  currentSecret: string;
  stateToPersist: CloudStateRecord;
  remoteSnapshot: CloudStateRecord;
  fetchedRemoteSnapshot: CloudStateRecord;
  pulledRevision: number | null;
  diagnosticHttpStatus: number | undefined;
  requiresEncryptionUpgrade: boolean;
  mergedLocalData: boolean;
  historyMigrationDeferred: boolean;
  wasUpdated: boolean;
  preservedLocalChanges: boolean;
  handlers: SyncOptions;
  sharedState: CloudWorkspaceSyncState;
  revisionCoordinator: Pick<CloudStateSyncRuntimeDependencies['revisionCoordinator'], 'recordPulledRevision'>;
  persistAcceptedCloudSnapshotCache: CloudSnapshotCache['persistAcceptedCloudSnapshotCache'];
  isCurrentSession: () => boolean;
  notifySnapshotApplied: () => void;
  pushCloudState: CloudPullRuntimeContext['pushCloudState'];
  verifyEncryptedCloudRecord: (previousRevision: number | null) => Promise<boolean>;
  showToast: (message: string, type: string) => void;
  logAppMessage: (message: string) => void;
  reportResult?: (success: boolean) => void;
}): Promise<boolean> {
  const { currentSecret, stateToPersist, remoteSnapshot, fetchedRemoteSnapshot, pulledRevision,
    diagnosticHttpStatus, requiresEncryptionUpgrade, mergedLocalData, historyMigrationDeferred,
    wasUpdated, preservedLocalChanges, handlers, sharedState, revisionCoordinator,
    persistAcceptedCloudSnapshotCache, isCurrentSession, notifySnapshotApplied,
    pushCloudState, verifyEncryptedCloudRecord, showToast, logAppMessage, reportResult } = input;
  sharedState.cloudStateBaseSnapshots.set(currentSecret, remoteSnapshot);
  recordCloudSyncDiagnostic({
    operation: 'pull', outcome: 'success', reason: 'confirmed',
    httpStatus: diagnosticHttpStatus, observedRevision: pulledRevision ?? undefined
  });
  if (sharedState.cloudStateConflictSecret === currentSecret) sharedState.cloudStateConflictSecret = null;
  sharedState.cloudStatePushFingerprints.delete(currentSecret);
  if (pulledRevision !== null) {
    revisionCoordinator.recordPulledRevision(pulledRevision);
    if (!requiresEncryptionUpgrade && !mergedLocalData && !historyMigrationDeferred) {
      void persistAcceptedCloudSnapshotCache(pulledRevision, fetchedRemoteSnapshot, currentSecret, isCurrentSession).catch((error) => {
        logSafeDiagnostic('warn', 'cloud-sync', error);
      });
    }
  }
  notifySnapshotApplied();
  if (handlers.allowCloudWrites !== false && requiresEncryptionUpgrade) {
    try {
      const saved = await pushCloudState(handlers.getState?.() || stateToPersist, {
        ...handlers, secret: currentSecret, persistAcceptedSnapshotCache: false, showToast: () => { }
      });
      if (!isCurrentSession()) return false;
      if (!saved) throw new Error('The encrypted cloud replacement was not confirmed.');
      const verified = await verifyEncryptedCloudRecord(pulledRevision);
      if (!isCurrentSession()) return false;
      if (!verified) throw new Error('The encrypted cloud replacement could not be verified.');
    } catch {
      if (!isCurrentSession()) return false;
      showToast(translateText(
        'Cloud encryption upgrade could not be verified. Your local portfolio is safe; retry cloud sync.',
        getAppLanguage()
      ), 'error');
      logAppMessage('[Cloud Security]: Encryption upgrade remains pending.');
    }
  } else if (handlers.allowCloudWrites !== false && (wasUpdated || mergedLocalData)) {
    pushCloudState(handlers.getState?.() || stateToPersist, {
      ...handlers, secret: currentSecret, showToast: () => { }
    }).catch((error) => logSafeDiagnostic('warn', 'cloud-sync', error));
  }
  if (preservedLocalChanges) handlers.onLocalChangesPreserved?.();
  handlers.onStatusChange?.(buildCloudSyncStatus(sharedState.cloudStateConflictSecret === currentSecret, false));
  reportResult?.(sharedState.cloudStateConflictSecret !== currentSecret);
  return true;
}
