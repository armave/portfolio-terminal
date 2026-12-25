import { prepareCloudStateSnapshot } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateInput, CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudSyncTransport } from './transport';

export const CLOSED_HISTORY_MIGRATION_KEY = 'closed_history_cloud_migrated_v1';

export interface CloudWorkspaceSyncState {
  cloudStatePushFingerprints: Map<string, string>;
  cloudStateBaseSnapshots: Map<string, CloudStateRecord>;
  cloudStateConflictSecret: string | null;
  legacyHistoryPreservationPending: {
    secret: string;
    history: { brokerExecutedTrades: unknown[]; cashflows: unknown[] };
  } | null;
}

export function createCloudWorkspaceSyncState(): CloudWorkspaceSyncState {
  return {
    cloudStatePushFingerprints: new Map<string, string>(),
    cloudStateBaseSnapshots: new Map<string, CloudStateRecord>(),
    cloudStateConflictSecret: null,
    legacyHistoryPreservationPending: null
  };
}

/** Preserve embedded legacy history until the separate encrypted record is confirmed. */
export function createCloudStateSnapshotPreparer(
  state: CloudWorkspaceSyncState,
  getActiveGatewaySecret: () => string,
  transport: CloudSyncTransport
): (value?: CloudStateInput) => CloudStateRecord {
  return (value?: CloudStateInput): CloudStateRecord => {
    const snapshot = prepareCloudStateSnapshot(value);
    let migrationComplete = false;
    try {
      migrationComplete = transport.getLocalStorage()?.getItem(CLOSED_HISTORY_MIGRATION_KEY) === '1';
    } catch {
      // Unavailable local metadata must preserve, not discard, legacy history.
    }
    if (migrationComplete) return snapshot;

    const pending = state.legacyHistoryPreservationPending;
    if (pending?.secret === getActiveGatewaySecret() &&
        (pending.history.brokerExecutedTrades.length || pending.history.cashflows.length)) {
      snapshot.brokerExecutedTrades = pending.history.brokerExecutedTrades;
      snapshot.cashflows = pending.history.cashflows;
    }
    return snapshot;
  };
}

/** Mark migration complete only after storage confirms the marker was persisted. */
export function createClosedHistoryMigrationMarker(
  state: CloudWorkspaceSyncState,
  transport: CloudSyncTransport
): (secret: string) => void {
  return (secret: string): void => {
    try {
      const storage = transport.getLocalStorage();
      if (!storage) return;
      storage.setItem(CLOSED_HISTORY_MIGRATION_KEY, '1');
      if (state.legacyHistoryPreservationPending?.secret === secret) {
        state.legacyHistoryPreservationPending = null;
      }
    } catch {
      // Keep legacy rows eligible for later outgoing snapshots if metadata cannot persist.
    }
  };
}

export function clearCloudWorkspaceSyncState(state: CloudWorkspaceSyncState): void {
  state.cloudStateConflictSecret = null;
  state.cloudStatePushFingerprints.clear();
  state.cloudStateBaseSnapshots.clear();
  state.legacyHistoryPreservationPending = null;
}
