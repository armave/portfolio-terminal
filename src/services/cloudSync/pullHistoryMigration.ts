import { logSafeDiagnostic } from '../safeDiagnostics';
import type { createCloudHistorySyncRuntime } from '../cloudHistorySyncRuntime';
import type { CloudStateSyncRuntimeDependencies, SyncOptions } from '../cloudWorkspaceSyncRuntime';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudSyncTransport } from './transport';
import { CLOSED_HISTORY_MIGRATION_KEY } from './sharedState';
import type { CloudWorkspaceSyncState } from './sharedState';

type HistoryRuntime = ReturnType<typeof createCloudHistorySyncRuntime>;

export async function migrateLegacyCloudHistory(input: {
  state: CloudStateRecord;
  secret: string;
  handlers: Pick<SyncOptions, 'allowCloudWrites'>;
  dependencies: Pick<CloudStateSyncRuntimeDependencies, 'loadSavedHistory' | 'normalizeFreedomTrades' | 'readCloudRevision'>;
  transport: Pick<CloudSyncTransport, 'getLocalStorage' | 'fetchWithTimeout' | 'apiUrl' | 'authHeaders'>;
  historyRuntime: HistoryRuntime;
  sharedState: CloudWorkspaceSyncState;
  isCurrentSession: () => boolean;
  markClosedHistoryMigrationComplete: (secret: string) => void;
}): Promise<{ stale: boolean; mergedLocalData: boolean; historyMigrationDeferred: boolean }> {
  const { state, secret, handlers, dependencies, transport, historyRuntime, sharedState, isCurrentSession, markClosedHistoryMigrationComplete } = input;
  const localHistory = dependencies.loadSavedHistory();
  const legacyCloudExecutions = dependencies.normalizeFreedomTrades(state.brokerExecutedTrades);
  const localExecutions = dependencies.normalizeFreedomTrades(localHistory.brokerExecutedTrades);
  const localExecutionsById = new Map(localExecutions.filter((trade) => Boolean(trade.id)).map((trade) => [trade.id, trade]));
  // Retain local fee allocation metadata while keeping the authenticated remote execution rows.
  const migratedExecutions = legacyCloudExecutions.map((trade) => {
    const local = localExecutionsById.get(trade.id);
    if (!local) return trade;
    const preserved = { ...trade };
    preserved.marginFeeAllocations = local.marginFeeAllocations ?? trade.marginFeeAllocations;
    preserved.openMarginFeeAllocations = local.openMarginFeeAllocations ?? trade.openMarginFeeAllocations;
    preserved.openMarginFee = local.openMarginFee ?? trade.openMarginFee;
    preserved.marginFee = local.marginFee ?? trade.marginFee;
    preserved.feesAndCommissions = local.feesAndCommissions ?? trade.feesAndCommissions;
    preserved.netProfit = local.netProfit ?? trade.netProfit;
    return preserved;
  });
  const embeddedLegacyHistory = {
    brokerExecutedTrades: migratedExecutions,
    cashflows: Array.isArray(state.cashflows) ? state.cashflows : []
  };
  const legacyHistory = {
    brokerExecutedTrades: migratedExecutions.length ? migratedExecutions : localHistory.brokerExecutedTrades,
    cashflows: localHistory.cashflows.length ? localHistory.cashflows : embeddedLegacyHistory.cashflows
  };
  const hasHistory = legacyHistory.brokerExecutedTrades.length > 0 || legacyHistory.cashflows.length > 0;
  const hasEmbeddedLegacyHistory = embeddedLegacyHistory.brokerExecutedTrades.length > 0 || embeddedLegacyHistory.cashflows.length > 0;
  let historyMigrationComplete = false;
  try {
    historyMigrationComplete = transport.getLocalStorage()?.getItem(CLOSED_HISTORY_MIGRATION_KEY) === '1';
  } catch {
    // Preserve embedded rows when local migration metadata is unavailable.
  }
  let historyMigrationDeferred = false;
  if (hasHistory && !historyMigrationComplete) {
    let historyMetadata: Response | null = null;
    try {
      historyMetadata = await transport.fetchWithTimeout(transport.apiUrl('/api/history'), {
        method: 'HEAD', headers: transport.authHeaders(secret), cache: 'no-store'
      });
    } catch (metadataError) {
      logSafeDiagnostic('warn', 'cloud-sync', metadataError);
    }
    if (!isCurrentSession()) return { stale: true, mergedLocalData: false, historyMigrationDeferred };
    const historyRevision = historyMetadata ? dependencies.readCloudRevision(historyMetadata.headers) : null;
    const dedicatedHistoryExists = historyMetadata?.status === 200 && historyMetadata.ok && historyRevision !== null;
    const dedicatedHistoryMissing = historyMetadata?.status === 404 && historyRevision === 0;
    if (dedicatedHistoryExists) {
      if (hasEmbeddedLegacyHistory) {
        sharedState.legacyHistoryPreservationPending = { secret, history: embeddedLegacyHistory };
        historyMigrationDeferred = true;
      }
    } else if (dedicatedHistoryMissing) {
      if (handlers.allowCloudWrites !== false) {
        const migrated = await historyRuntime.pushCloudHistory(legacyHistory, secret, historyRevision);
        if (!isCurrentSession()) return { stale: true, mergedLocalData: false, historyMigrationDeferred };
        if (!migrated) {
          sharedState.legacyHistoryPreservationPending = { secret, history: embeddedLegacyHistory };
          historyMigrationDeferred = true;
        }
      } else {
        sharedState.legacyHistoryPreservationPending = { secret, history: embeddedLegacyHistory };
        historyMigrationDeferred = true;
      }
    } else {
      const historySnapshot = await historyRuntime.pullCloudHistorySnapshotForMigration(secret);
      if (!isCurrentSession()) return { stale: true, mergedLocalData: false, historyMigrationDeferred };
      if (!historySnapshot.history && (legacyHistory.brokerExecutedTrades.length || legacyHistory.cashflows.length)) {
        if (handlers.allowCloudWrites !== false) {
          const migrated = await historyRuntime.pushCloudHistory(legacyHistory, secret, historySnapshot.revision);
          if (!isCurrentSession()) return { stale: true, mergedLocalData: false, historyMigrationDeferred };
          if (!migrated) {
            sharedState.legacyHistoryPreservationPending = { secret, history: embeddedLegacyHistory };
            historyMigrationDeferred = true;
          }
        } else {
          sharedState.legacyHistoryPreservationPending = { secret, history: embeddedLegacyHistory };
          historyMigrationDeferred = true;
        }
      } else if (historySnapshot.history?.marketHistoryOnly === true) {
        // An archive-only record is not a migrated broker execution/cashflow
        // checkpoint. Preserve and migrate the embedded rows through the normal
        // revision-checked history writer before advancing this marker.
        if (handlers.allowCloudWrites !== false) {
          const migrated = await historyRuntime.pushCloudHistory(legacyHistory, secret, historySnapshot.revision);
          if (!isCurrentSession()) return { stale: true, mergedLocalData: false, historyMigrationDeferred };
          if (!migrated) {
            sharedState.legacyHistoryPreservationPending = { secret, history: embeddedLegacyHistory };
            historyMigrationDeferred = true;
          }
        } else {
          sharedState.legacyHistoryPreservationPending = { secret, history: embeddedLegacyHistory };
          historyMigrationDeferred = true;
        }
      } else if (historySnapshot.history) {
        markClosedHistoryMigrationComplete(secret);
      }
    }
  }
  delete state.brokerExecutedTrades;
  delete state.cashflows;
  return { stale: !isCurrentSession(), mergedLocalData: hasHistory && !historyMigrationDeferred, historyMigrationDeferred };
}
