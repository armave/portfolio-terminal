import { logSafeDiagnostic } from '../safeDiagnostics';
import { getAppLanguage, translateText } from '../i18n';
import { assertValidCloudPortfolioPayload } from '../cloudPayloadValidation';
import {
  areCloudStatePayloadsEqual,
  buildCloudSyncFailureDiagnostic,
  buildCloudSyncStatus,
  classifyCloudSyncFailure,
  cloudStateFingerprint,
  hasAesGcmV2Envelope,
  isCloudRevisionNewer,
  resolveCloudWorkspaceConflict
} from '../cloudWorkspaceConflictHelpers';
import { describeLargestCloudStateFields, isRecord, prepareCloudStateSnapshot } from '../cloudWorkspaceSyncHelpers';
import { recordCloudSyncDiagnostic, type CloudSyncDiagnosticReason } from '../cloudSyncDiagnostics';
import type { CloudStateInput, CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudSyncModuleContext } from './types';
import type { SyncOptions } from '../cloudWorkspaceSyncRuntime';

const MAX_CLOUD_STATE_PLAINTEXT_BYTES = 14 * 1024 * 1024;

export function createCloudPushRuntime(context: CloudSyncModuleContext) {
  const { dependencies, transport, snapshotCache, sharedState, prepareCloudStateSnapshotForSync } = context;
  const {
    workerProxyUrl,
    getActiveGatewaySecret,
    encryptCloudPayload,
    decryptCloudPayload,
    readCloudRevision,
    revisionCoordinator,
    processRollovers
  } = dependencies;
  const {
    fetchWithTimeout,
    apiUrl,
    authHeaders,
    responseError,
    pushCloudWrite
  } = transport;
  const { refreshAcceptedCloudSnapshotCache } = snapshotCache;

async function tryAutoReconcileCloudConflict(
  conflictedState: CloudStateInput,
  secret: string,
  expectedRevision: number,
  handlers: SyncOptions
): Promise<boolean> {
  const applyReconciledState = handlers.applyAutoReconciledState;
  const base = sharedState.cloudStateBaseSnapshots.get(secret);
  const isCurrentSession = handlers.isCurrentSession || (() => true);
  const fail = (
    reason: CloudSyncDiagnosticReason,
    httpStatus?: number,
    observedRevision?: number
  ): false => {
    recordCloudSyncDiagnostic({
      operation: 'reconcile', outcome: 'conflict', reason,
      httpStatus, expectedRevision, observedRevision
    });
    return false;
  };
  if (!applyReconciledState || !base) return fail('no-accepted-baseline');

  try {
    const response = await fetchWithTimeout(apiUrl('/api/state'), {
      method: 'GET',
      headers: authHeaders(secret),
      cache: 'no-store'
    });
    if (!isCurrentSession()) return false;

    const latestRevision = readCloudRevision(response.headers);
    // Classify an HTTP failure before requiring a revision header: error responses
    // commonly omit ETag, but their status is the most actionable diagnostic.
    if (response.status !== 404 && !response.ok) {
      return fail(classifyCloudSyncFailure(undefined, response.status), response.status, latestRevision ?? undefined);
    }
    // A previously populated workspace disappearing may represent an explicit
    // destructive reset. Never auto-adopt an empty snapshot over that base.
    if (response.status === 404 && Object.keys(base).length > 0) {
      return fail('remote-record-missing', 404, latestRevision ?? undefined);
    }
    if (latestRevision === null || !isCloudRevisionNewer(latestRevision, expectedRevision)) {
      return fail('latest-revision-unavailable', response.status, latestRevision ?? undefined);
    }

    let remoteState: CloudStateRecord;
    if (response.status === 404) {
      remoteState = {};
    } else {
      const body: unknown = await response.json();
      if (!isCurrentSession()) return false;
      if (!isRecord(body) || !hasAesGcmV2Envelope(body.encryptedPayload)) {
        return fail('invalid-payload', response.status, latestRevision);
      }
      const decrypted = await decryptCloudPayload(body.encryptedPayload, secret);
      if (!isCurrentSession()) return false;
      if (decrypted.legacy) return fail('legacy-history-requires-migration', response.status, latestRevision);
      const parsed: unknown = JSON.parse(decrypted.plaintext);
      assertValidCloudPortfolioPayload(parsed);
      const parsedState = parsed as CloudStateRecord;
      // Legacy embedded history still needs the normal migration path; do not
      // strip it during an automatic portfolio-only reconciliation.
      if (
        (Array.isArray(parsedState.brokerExecutedTrades) && parsedState.brokerExecutedTrades.length > 0) ||
        (Array.isArray(parsedState.cashflows) && parsedState.cashflows.length > 0)
      ) {
        return fail('legacy-history-requires-migration', response.status, latestRevision);
      }
      processRollovers(parsedState);
      remoteState = prepareCloudStateSnapshot(parsedState);
    }

    const remoteFingerprint = cloudStateFingerprint(remoteState);
    if (handlers.cloudAuthoritative === true) {
      // A 409 means the server has a newer accepted revision. Adopt that exact
      // validated snapshot instead of merging stale device financial state back.
      const applied = await applyReconciledState(remoteState, true);
      if (applied === false || !isCurrentSession()) {
        return fail('local-apply-rejected', response.status, latestRevision);
      }
      // Trust the new server revision only after the canonical local commit has
      // accepted the cloud snapshot and the authenticated session is still current.
      revisionCoordinator.recordPulledRevision(latestRevision);

      sharedState.cloudStateBaseSnapshots.set(secret, remoteState);
      sharedState.cloudStatePushFingerprints.set(secret, remoteFingerprint);
      refreshAcceptedCloudSnapshotCache(latestRevision, remoteState, secret, isCurrentSession);
      if (sharedState.cloudStateConflictSecret === secret) sharedState.cloudStateConflictSecret = null;
      recordCloudSyncDiagnostic({
        operation: 'reconcile', outcome: 'success', reason: 'auto-reconciled',
        expectedRevision, observedRevision: latestRevision
      });
      handlers.onStatusChange?.('synced');
      handlers.logAppMessage?.(
        '[Cloud Conflict]: The latest validated cloud snapshot replaced this device snapshot during automatic recovery.'
      );
      return true;
    }

    const latestLocal = handlers.getState?.() || conflictedState;
    const localState = prepareCloudStateSnapshot(latestLocal);
    const merged = resolveCloudWorkspaceConflict(base, localState, remoteState);
    if (!merged) return fail('overlapping-edits', response.status, latestRevision);

    const mergedFingerprint = cloudStateFingerprint(merged);
    let encryptedMerged: string | null = null;
    let acceptedCacheRevision: number | null = latestRevision;
    if (!areCloudStatePayloadsEqual(merged, remoteState)) {
      const serialized = JSON.stringify(merged);
      const serializedBytes = new TextEncoder().encode(serialized).byteLength;
      if (serializedBytes > MAX_CLOUD_STATE_PLAINTEXT_BYTES) {
        return fail('invalid-payload', response.status, latestRevision);
      }
      encryptedMerged = await encryptCloudPayload(serialized, secret);
      if (!isCurrentSession()) return false;

      // Encryption is asynchronous. Refuse to apply the earlier candidate if
      // the user edited this device while the background merge was preparing.
      const localAfterEncryption = prepareCloudStateSnapshot(handlers.getState?.() || conflictedState);
      if (!areCloudStatePayloadsEqual(localAfterEncryption, localState)) {
        return fail('local-edits-changed-during-merge', response.status, latestRevision);
      }
    }

    // Advance the pull generation before importing state: store subscribers may
    // enqueue another save during import and must capture the refreshed revision.
    revisionCoordinator.recordPulledRevision(latestRevision);
    const applied = await applyReconciledState(merged);
    if (applied === false || !isCurrentSession()) {
      return fail('local-apply-rejected', response.status, latestRevision);
    }

    if (mergedFingerprint !== remoteFingerprint) {
      const retry = await pushCloudWrite(apiUrl('/api/state'), {
        method: 'POST',
        headers: authHeaders(secret, `"${latestRevision}"`),
        body: JSON.stringify({ encryptedPayload: encryptedMerged })
      }, isCurrentSession);
      if (!isCurrentSession()) return false;
      if (!retry.ok) return fail('conditional-retry-failed', retry.status, latestRevision);
      const responseRevision = readCloudRevision(retry.headers);
      const savedRevision = responseRevision ?? latestRevision + 1;
      revisionCoordinator.setRevision(savedRevision);
      // Persist only an explicit server revision for a newly written merged state.
      acceptedCacheRevision = responseRevision;
    }

    sharedState.cloudStateBaseSnapshots.set(secret, merged);
    sharedState.cloudStatePushFingerprints.set(secret, mergedFingerprint);
    if (acceptedCacheRevision !== null) {
      refreshAcceptedCloudSnapshotCache(acceptedCacheRevision, merged, secret, isCurrentSession);
    }
    if (sharedState.cloudStateConflictSecret === secret) sharedState.cloudStateConflictSecret = null;
    recordCloudSyncDiagnostic({
      operation: 'reconcile', outcome: 'success', reason: 'auto-reconciled',
      expectedRevision, observedRevision: latestRevision
    });
    handlers.onStatusChange?.('synced');
    (handlers.logAppMessage || ((_message: string) => logSafeDiagnostic('info', 'cloud-sync'))) (
      '[Cloud Conflict]: Non-conflicting changes were reconciled and synchronized in the background.'
    );
    return true;
  } catch (error) {
    recordCloudSyncDiagnostic(buildCloudSyncFailureDiagnostic({
      operation: 'reconcile', error, expectedRevision, outcome: 'conflict'
    }));
    // The original local snapshot remains available. Keep the conflict latch
    // set and let the existing recovery panel handle ambiguous or failed cases.
    return false;
  }
}

function pushCloudState(state?: CloudStateInput, options: SyncOptions = {}): Promise<boolean> {
  return revisionCoordinator.enqueueWrite((expectedRevision) =>
    performPushCloudState(state, options, expectedRevision)
  );
}

async function performPushCloudState(
  state: CloudStateInput | undefined = undefined,
  options: SyncOptions = {},
  expectedRevision: number
): Promise<boolean> {
  const handlers: SyncOptions = typeof options === 'function' ? {} : options;
  const {
    getState,
    logAppMessage = (_msg: string) => logSafeDiagnostic('info', 'cloud-sync'),
    showToast = (_msg: string, _type: string) => logSafeDiagnostic('info', 'cloud-sync')
  } = handlers;
  const isCurrentSession = handlers.isCurrentSession || (() => true);
  if (!isCurrentSession()) return false;
  let diagnosticHttpStatus: number | undefined;

  const currentState = state || (typeof getState === 'function' ? getState() : {});
  const currentSecret = handlers.secret || getActiveGatewaySecret();

  if (!currentSecret) {
    recordCloudSyncDiagnostic({ operation: 'push', outcome: 'error', reason: 'missing-credentials' });
    showToast('Gateway Secret required to access cloud state.', 'error');
    return false;
  }
  if (sharedState.cloudStateConflictSecret === currentSecret) {
    recordCloudSyncDiagnostic({ operation: 'push', outcome: 'conflict', reason: 'revision-conflict', expectedRevision });
    handlers.onStatusChange?.('conflict');
    return false;
  }

  try {
    // Closed history has its own record and is synchronized only by its data
    // owner when source history or calculated fee metadata actually changes.
    // Portfolio UI/state writes must never implicitly trigger history GET/POST pairs.
    const stateToEncrypt = prepareCloudStateSnapshotForSync(currentState);
    const stateFingerprint = cloudStateFingerprint(stateToEncrypt);
    if (sharedState.cloudStatePushFingerprints.get(currentSecret) === stateFingerprint) {
      recordCloudSyncDiagnostic({
        operation: 'push', outcome: 'success', reason: 'confirmed', expectedRevision,
        observedRevision: revisionCoordinator.getRevision?.()
      });
      handlers.onStatusChange?.('synced');
      return true;
    }

    const serializedState = JSON.stringify(stateToEncrypt);
    const serializedBytes = new TextEncoder().encode(serializedState).byteLength;
    if (serializedBytes > MAX_CLOUD_STATE_PLAINTEXT_BYTES) {
      const largestFields = describeLargestCloudStateFields(stateToEncrypt);
      throw new Error(`Cloud state is still too large after compacting (${(serializedBytes / 1024 / 1024).toFixed(2)} MB; limit ${(MAX_CLOUD_STATE_PLAINTEXT_BYTES / 1024 / 1024).toFixed(0)} MB). Largest fields: ${largestFields}.`);
    }
    const ciphertext = await encryptCloudPayload(serializedState, currentSecret);
    if (!isCurrentSession()) return false;
    // Do not flash the sync indicator for unchanged snapshots or a latched conflict.
    handlers.onPushStart?.();
    const payload = { encryptedPayload: ciphertext };

    const url = new URL('/api/state', workerProxyUrl);
    const res = await pushCloudWrite(url.toString(), {
      method: 'POST',
      headers: authHeaders(currentSecret, `"${expectedRevision}"`),
      body: JSON.stringify(payload)
    }, isCurrentSession);
    if (!isCurrentSession()) return false;
    diagnosticHttpStatus = res.status;

    if (!res.ok) {
      if (res.status === 409) {
        // The Worker revision-recovery contract is HTTP 409. Other HTTP failures
        // retain the ordinary error status and use a fixed, redacted notification.
        recordCloudSyncDiagnostic({
          operation: 'push', outcome: 'conflict', reason: 'revision-conflict',
          httpStatus: 409, expectedRevision
        });
        sharedState.cloudStateConflictSecret = currentSecret;
        const reconciled = await tryAutoReconcileCloudConflict(
          currentState,
          currentSecret,
          expectedRevision,
          handlers
        );
        if (reconciled) return true;

        // Report a visible conflict only after background recovery is declined
        // or fails, so successful auto-reconciliation does not flicker the UI.
        handlers.onStatusChange?.('conflict');
        const conflictMessage = translateText(
          'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.',
          getAppLanguage()
        );
        showToast(conflictMessage, 'error');
        logAppMessage('[Cloud Conflict]: Shared cloud state changed; local edits were preserved pending reconciliation.');
        return false;
      }
      throw new Error(await responseError(res));
    }

    const savedRevision = readCloudRevision(res.headers);
    if (savedRevision !== null) {
      revisionCoordinator.setRevision(savedRevision);
      if (handlers.persistAcceptedSnapshotCache !== false) {
        refreshAcceptedCloudSnapshotCache(savedRevision, stateToEncrypt, currentSecret, isCurrentSession);
      }
    }
    sharedState.cloudStatePushFingerprints.set(currentSecret, stateFingerprint);
    sharedState.cloudStateBaseSnapshots.set(currentSecret, stateToEncrypt);
    recordCloudSyncDiagnostic({
      operation: 'push', outcome: 'success', reason: 'confirmed',
      httpStatus: diagnosticHttpStatus, expectedRevision, observedRevision: savedRevision ?? undefined
    });

    handlers.onStatusChange?.('synced');
    return true;
  } catch (err: unknown) {
    if (!isCurrentSession()) return false;
    recordCloudSyncDiagnostic(buildCloudSyncFailureDiagnostic({
      operation: 'push',
      error: err,
      httpStatus: diagnosticHttpStatus,
      expectedRevision,
      outcome: 'error'
    }));
    logSafeDiagnostic('error', 'cloud-sync', err);
    handlers.onStatusChange?.(buildCloudSyncStatus(sharedState.cloudStateConflictSecret === currentSecret, true));
    showToast(translateText('Cloud sync failed', getAppLanguage()), 'error');
    return false;
  }
}

  return { pushCloudState };
}
