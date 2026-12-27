import { logSafeDiagnostic } from '../safeDiagnostics';
import { getAppLanguage, translateText } from '../i18n';
import { assertValidCloudPortfolioPayload } from '../cloudPayloadValidation';
import { classifyCloudSyncFailure } from '../cloudWorkspaceConflictHelpers';
import { prepareCloudStateSnapshot, toCloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import { recordCloudSyncDiagnostic } from '../cloudSyncDiagnostics';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { SyncOptions } from '../cloudWorkspaceSyncRuntime';
import type { CloudPullRuntimeContext } from './types';
import { assertValidCloudPortfolioPayload } from '../cloudPayloadValidation';
import { fetchCloudStateResponse, hydrateCloudStatePayload, verifyEncryptedCloudRecord } from './pullPayloadHydration';
import { migrateLegacyCloudHistory } from './pullHistoryMigration';
import { handleMissingCloudStateResponse, tryUnchangedStartupSnapshot } from './pullSnapshotHandling';
import { applyPulledCloudState, reconcilePulledCloudState } from './pullReconciliation';
import { finalizeSuccessfulCloudPull } from './pullCommitFinalization';
import { handleFailedCloudPull } from './pullFailureHandling';

export function createCloudPullRuntime(context: CloudPullRuntimeContext) {
  const {
    dependencies,
    transport,
    snapshotCache,
    sharedState,
    historyRuntime,
    pushCloudState,
    prepareCloudStateSnapshotForSync,
    markClosedHistoryMigrationComplete
  } = context;
  const {
    getActiveGatewaySecret,
    decryptCloudPayload,
    prepareCloudDecryptionKey,
    readCloudRevision,
    revisionCoordinator,
    processRollovers,
    loadSavedState,
    saveState
  } = dependencies;
  const {
    fetchWithTimeout,
    apiUrl,
    authHeaders,
    responseError,
    now
  } = transport;




async function pullCloudState(
  options: SyncOptions | ((state: CloudStateRecord) => void) = {},
  reportResult?: (success: boolean) => void
): Promise<CloudStateRecord> {
  const handlers: SyncOptions = typeof options === 'function' ? { pullCloudAndRewriteLocal: options } : options;
  const {
    state,
    pullCloudAndRewriteLocal,
    showToast = (_msg: string, _type: string) => logSafeDiagnostic('info', 'cloud-sync'),
    logAppMessage = (_msg: string) => logSafeDiagnostic('info', 'cloud-sync')
  } = handlers;

  const currentSecret = handlers.secret || getActiveGatewaySecret();
  const isCurrentSession = handlers.isCurrentSession || (() => true);
  const pullBaseline = handlers.protectLocalEditsDuringPull && handlers.cloudAuthoritative !== true
    ? prepareCloudStateSnapshot(handlers.getState?.() || state)
    : null;
  let diagnosticHttpStatus: number | undefined;
  let diagnosticObservedRevision: number | undefined;
  const stalePullFallback = (): CloudStateRecord => {
    reportResult?.(false);
    return loadSavedState(toCloudStateRecord(state));
  };
  const notifySnapshotApplied = (): void => {
    try {
      handlers.onSnapshotApplied?.();
    } catch (error) {
      // Readiness observers must not turn an already committed cloud snapshot into a failed pull.
      logSafeDiagnostic('warn', 'cloud-sync', error);
    }
  };

  if (!currentSecret) {
    recordCloudSyncDiagnostic({ operation: 'pull', outcome: 'error', reason: 'missing-credentials' });
    handlers.onStatusChange?.('error');
    reportResult?.(false);
    showToast('Gateway Secret required to access cloud state.', 'error');
    return loadSavedState(toCloudStateRecord(state));
  }

  const startupProbe = await tryUnchangedStartupSnapshot({
    handlers, currentSecret, sharedState, snapshotCache,
    transport: { ...transport, readCloudRevision },
    revisionCoordinator, prepareCloudStateSnapshotForSync, isCurrentSession,
    notifySnapshotApplied, reportResult
  });
  if (startupProbe.status === 'stale') return stalePullFallback();
  if (startupProbe.status === 'accepted') return startupProbe.state;

  try {
    const fetchResult = await fetchCloudStateResponse({
      handlers, secret: currentSecret, isCurrentSession, prepareCloudDecryptionKey, transport
    });
    if (fetchResult.status === 'stale') return stalePullFallback();
    const { response: res, decryptionKeyPreparation } = fetchResult;
    diagnosticHttpStatus = res.status;
    const pulledRevision = readCloudRevision(res.headers);
    diagnosticObservedRevision = pulledRevision ?? undefined;

    if (res.status === 404) {
      return handleMissingCloudStateResponse({
        currentSecret, state, pulledRevision, handlers, sharedState, revisionCoordinator,
        persistAcceptedCloudSnapshotCache: snapshotCache.persistAcceptedCloudSnapshotCache,
        isCurrentSession, loadSavedState, notifySnapshotApplied, reportResult, showToast, logAppMessage
      });
    }

    if (!res.ok) {
      const responseErrorMessage = await responseError(res);
      if (!isCurrentSession()) return stalePullFallback();
      throw new Error(responseErrorMessage);
    }

    const responseBody: unknown = await res.json();
    if (!isCurrentSession()) return stalePullFallback();
    const hydration = await hydrateCloudStatePayload({
      responseBody, secret: currentSecret, decryptionKeyPreparation,
      isCurrentSession, decryptCloudPayload, now
    });
    if (hydration.status === 'stale') return stalePullFallback();
    const { state: parsedState, fetchedRemoteSnapshot, requiresEncryptionUpgrade } = hydration;

    const historyMigration = await migrateLegacyCloudHistory({
      state: parsedState, secret: currentSecret, handlers, dependencies, transport,
      historyRuntime, sharedState, isCurrentSession, markClosedHistoryMigrationComplete
    });
    if (historyMigration.stale) return stalePullFallback();
    const { mergedLocalData, historyMigrationDeferred } = historyMigration;

    if (!isCurrentSession()) return stalePullFallback();
    const wasUpdated = processRollovers(parsedState);
    const remoteSnapshot = prepareCloudStateSnapshot(parsedState as CloudStateRecord);
    const reconciliation = reconcilePulledCloudState(
      pullBaseline,
      pullBaseline ? prepareCloudStateSnapshot(handlers.getState?.() || state) : null,
      remoteSnapshot
    );
    if (!reconciliation) {
      recordCloudSyncDiagnostic({
        operation: 'pull', outcome: 'conflict', reason: 'overlapping-edits',
        httpStatus: 200, observedRevision: pulledRevision ?? undefined
      });
      sharedState.cloudStateBaseSnapshots.set(currentSecret, remoteSnapshot);
      sharedState.cloudStateConflictSecret = currentSecret;
      handlers.onStatusChange?.('conflict');
      logAppMessage('Cloud startup sync found overlapping local and remote portfolio edits. The local workspace was preserved; resolve the cloud conflict before syncing.');
      reportResult?.(false);
      return loadSavedState(toCloudStateRecord(state));
    }
    const { state: stateToPersist, preservedLocalChanges } = reconciliation;
    const applied = await applyPulledCloudState({
      state: stateToPersist, handlers, saveState, isCurrentSession,
      onApplyFailure: (applicationError) => {
        recordCloudSyncDiagnostic({
          operation: 'pull', outcome: 'conflict',
          reason: classifyCloudSyncFailure(applicationError) === 'transaction-history-conflict'
            ? 'transaction-history-conflict' : 'local-apply-rejected',
          httpStatus: 200, observedRevision: pulledRevision ?? undefined
        });
        sharedState.cloudStateConflictSecret = currentSecret;
      }
    });
    if (!applied) return stalePullFallback();

    const finalized = await finalizeSuccessfulCloudPull({
      currentSecret, stateToPersist, remoteSnapshot, fetchedRemoteSnapshot,
      pulledRevision, diagnosticHttpStatus, requiresEncryptionUpgrade, mergedLocalData,
      historyMigrationDeferred, wasUpdated, preservedLocalChanges, handlers, sharedState,
      revisionCoordinator, persistAcceptedCloudSnapshotCache: snapshotCache.persistAcceptedCloudSnapshotCache,
      isCurrentSession, notifySnapshotApplied, pushCloudState,
      verifyEncryptedCloudRecord: (previousRevision) => verifyEncryptedCloudRecord({
        path: '/api/state', secret: currentSecret, isCurrentSession, previousRevision,
        transport, readCloudRevision, decryptCloudPayload, validate: assertValidCloudPortfolioPayload
      }),
      showToast, logAppMessage, reportResult
    });
    if (!finalized) return stalePullFallback();
    return stateToPersist;
  } catch (err: unknown) {
    return handleFailedCloudPull({
      error: err, currentSecret, state, handlers, sharedState,
      diagnosticHttpStatus, diagnosticObservedRevision, isCurrentSession,
      loadSavedState, showToast, logAppMessage, reportResult
    });
  }
}

  return { pullCloudState };
}
