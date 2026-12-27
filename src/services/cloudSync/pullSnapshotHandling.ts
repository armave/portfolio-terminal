import { getAppLanguage, translateText } from '../i18n';
import { logSafeDiagnostic } from '../safeDiagnostics';
import { cloudStateFingerprint, isCloudRevisionUnchanged } from '../cloudWorkspaceConflictHelpers';
import { recordCloudSyncDiagnostic } from '../cloudSyncDiagnostics';
import { toCloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateInput, CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateSyncRuntimeDependencies, SyncOptions } from '../cloudWorkspaceSyncRuntime';
import type { CloudSnapshotCache } from './snapshotCache';
import type { CloudSyncTransport } from './transport';
import type { CloudWorkspaceSyncState } from './sharedState';

type ProbeTransport = Pick<CloudSyncTransport, 'fetchWithSnapshotProbeTimeout' | 'apiUrl' | 'authHeaders'> & {
  readCloudRevision: CloudStateSyncRuntimeDependencies['readCloudRevision'];
};
export function shouldTryUnchangedStartupSnapshot(input: {
  handlers: SyncOptions;
  currentSecret: string;
  sharedState: Pick<CloudWorkspaceSyncState, 'cloudStateConflictSecret'>;
}): boolean {
  const { handlers, currentSecret, sharedState } = input;
  return (
    (!handlers.startupSnapshot || handlers.startupSnapshot.stateUnchanged === true) &&
    handlers.skipUnchangedSnapshotOnStartup === true &&
    handlers.cloudAuthoritative === true &&
    handlers.replaceLocalState !== true &&
    sharedState.cloudStateConflictSecret !== currentSecret
  );
}

export type StartupSnapshotResult =
  | { status: 'continue' }
  | { status: 'stale' }
  | { status: 'accepted'; state: CloudStateRecord };

export async function tryUnchangedStartupSnapshot(input: {
  handlers: SyncOptions;
  currentSecret: string;
  sharedState: CloudWorkspaceSyncState;
  snapshotCache: Pick<CloudSnapshotCache, 'readAcceptedCloudSnapshotCache' | 'digestCloudSnapshot'>;
  transport: ProbeTransport;
  revisionCoordinator: Pick<CloudStateSyncRuntimeDependencies['revisionCoordinator'], 'recordPulledRevision'>;
  prepareCloudStateSnapshotForSync: (value?: CloudStateInput) => CloudStateRecord;
  isCurrentSession: () => boolean;
  notifySnapshotApplied: () => void;
  reportResult?: (success: boolean) => void;
}): Promise<StartupSnapshotResult> {
  const { handlers, currentSecret, sharedState, snapshotCache, transport, revisionCoordinator,
    prepareCloudStateSnapshotForSync, isCurrentSession, notifySnapshotApplied, reportResult } = input;
  if (shouldTryUnchangedStartupSnapshot({ handlers, currentSecret, sharedState })) {
    const cachedSnapshot = await snapshotCache.readAcceptedCloudSnapshotCache(currentSecret);
    if (!isCurrentSession()) return { status: 'stale' };
    if (cachedSnapshot) {
      const localStateAtProbeStart = handlers.getState?.() || handlers.state;
      const localSnapshotAtProbeStart = prepareCloudStateSnapshotForSync(localStateAtProbeStart);
      const localFingerprintAtProbeStart = await snapshotCache.digestCloudSnapshot(localSnapshotAtProbeStart);
      if (!isCurrentSession()) return { status: 'stale' };
      if (localFingerprintAtProbeStart && localFingerprintAtProbeStart === cachedSnapshot.fingerprint) {
        let metadataResponse: Response | null = handlers.startupSnapshot?.stateUnchanged === true
          ? new Response(null, {
            status: handlers.startupSnapshot.statePresent === true ? 200 : 404,
            headers: { ETag: '"' + handlers.startupSnapshot.stateRevision + '"' }
          })
          : null;
        if (!metadataResponse) {
          try {
            metadataResponse = await transport.fetchWithSnapshotProbeTimeout(transport.apiUrl('/api/state'), {
              method: 'HEAD', headers: transport.authHeaders(currentSecret), cache: 'no-store'
            });
          } catch (probeError) {
            logSafeDiagnostic('warn', 'cloud-sync', probeError);
          }
        }
        if (!isCurrentSession()) return { status: 'stale' };
        const probedRevision = metadataResponse ? transport.readCloudRevision(metadataResponse.headers) : null;
        if (metadataResponse?.status === 404 && cachedSnapshot.revision > 0) {
          sharedState.cloudStateBaseSnapshots.set(currentSecret, localSnapshotAtProbeStart);
        }
        const unchangedRevision = metadataResponse !== null &&
          isCloudRevisionUnchanged(probedRevision, cachedSnapshot.revision) &&
          ((metadataResponse.status === 200 && metadataResponse.ok) ||
            (metadataResponse.status === 404 && probedRevision === 0));
        if (metadataResponse !== null && probedRevision !== null && unchangedRevision) {
          const latestLocalState = handlers.getState?.() || localStateAtProbeStart;
          const latestLocalSnapshot = prepareCloudStateSnapshotForSync(latestLocalState);
          const latestLocalFingerprint = await snapshotCache.digestCloudSnapshot(latestLocalSnapshot);
          if (!isCurrentSession()) return { status: 'stale' };
          if (latestLocalFingerprint === cachedSnapshot.fingerprint) {
            revisionCoordinator.recordPulledRevision(probedRevision);
            sharedState.cloudStateBaseSnapshots.set(currentSecret, latestLocalSnapshot);
            sharedState.cloudStatePushFingerprints.set(currentSecret, cloudStateFingerprint(latestLocalSnapshot));
            recordCloudSyncDiagnostic({
              operation: 'pull', outcome: 'success', reason: 'confirmed',
              httpStatus: metadataResponse.status, observedRevision: probedRevision
            });
            handlers.onStatusChange?.('synced');
            notifySnapshotApplied();
            reportResult?.(true);
            return { status: 'accepted', state: toCloudStateRecord(latestLocalState) };
          }
        }
      }
    }
  }
  return { status: 'continue' };
}

export function handleMissingCloudStateResponse(input: {
  currentSecret: string;
  state: CloudStateInput | undefined;
  pulledRevision: number | null;
  handlers: SyncOptions;
  sharedState: CloudWorkspaceSyncState;
  revisionCoordinator: Pick<CloudStateSyncRuntimeDependencies['revisionCoordinator'], 'recordPulledRevision'> &
    Partial<Pick<CloudStateSyncRuntimeDependencies['revisionCoordinator'], 'getRevision'>>;
  persistAcceptedCloudSnapshotCache: CloudSnapshotCache['persistAcceptedCloudSnapshotCache'];
  isCurrentSession: () => boolean;
  loadSavedState: CloudStateSyncRuntimeDependencies['loadSavedState'];
  notifySnapshotApplied: () => void;
  reportResult?: (success: boolean) => void;
  showToast: (message: string, type: string) => void;
  logAppMessage: (message: string) => void;
}): CloudStateRecord {
  const { currentSecret, state, pulledRevision, handlers, sharedState, revisionCoordinator,
    persistAcceptedCloudSnapshotCache, isCurrentSession, loadSavedState, notifySnapshotApplied,
    reportResult, showToast, logAppMessage } = input;
  const acceptedBase = sharedState.cloudStateBaseSnapshots.get(currentSecret);
  const knownRevision = revisionCoordinator.getRevision?.() ?? 0;
  const previouslyPopulated = Boolean((acceptedBase && Object.keys(acceptedBase).length > 0) ||
    (Number.isSafeInteger(knownRevision) && knownRevision > 0));
  if (previouslyPopulated) {
    recordCloudSyncDiagnostic({
      operation: 'pull', outcome: 'conflict', reason: 'remote-record-missing',
      httpStatus: 404, expectedRevision: knownRevision, observedRevision: pulledRevision ?? undefined
    });
    sharedState.cloudStateConflictSecret = currentSecret;
    const message = translateText(
      'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.',
      getAppLanguage()
    );
    handlers.onStatusChange?.('conflict');
    showToast(message, 'error');
    logAppMessage('[Cloud Conflict]: The shared cloud record is missing after a previously accepted revision. The local workspace was preserved.');
    reportResult?.(false);
    return loadSavedState(toCloudStateRecord(state));
  }
  recordCloudSyncDiagnostic({
    operation: 'pull', outcome: 'success', reason: 'confirmed', httpStatus: 404,
    expectedRevision: revisionCoordinator.getRevision?.() ?? 0, observedRevision: pulledRevision ?? undefined
  });
  if (sharedState.cloudStateConflictSecret === currentSecret) sharedState.cloudStateConflictSecret = null;
  sharedState.cloudStateBaseSnapshots.set(currentSecret, {});
  handlers.onStatusChange?.('synced');
  sharedState.cloudStatePushFingerprints.delete(currentSecret);
  if (pulledRevision !== null) {
    revisionCoordinator.recordPulledRevision(pulledRevision);
    void persistAcceptedCloudSnapshotCache(pulledRevision, {}, currentSecret, isCurrentSession).catch((error) => {
      logSafeDiagnostic('warn', 'cloud-sync', error);
    });
  }
  notifySnapshotApplied();
  reportResult?.(true);
  logAppMessage('[KV Cloud]: State not found (404). Accepted an empty cloud baseline and retained local storage.');
  return loadSavedState(toCloudStateRecord(state));
}
