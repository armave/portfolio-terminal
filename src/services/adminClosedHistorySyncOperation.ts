import {
  applyCashflowAllocationsToBrokerExecutions,
  applyCashflowAllocationsToClosedTrades,
  aggregateOpenBrokerMarginFeeAllocationsByTicker,
  applyCashflowAllocationsToMarginPositions,
  mergeBrokerExecutionHistory,
  preservePersistedBrokerFeeAllocations
} from '../domain/closedHistoryFees';
import {
  getFreedomCashflowRefreshStartDate,
  mergeFreedomCashflowRows,
  normalizeSavedFreedomCashflows
} from '../domain/freedomCashflows';
import { calculateFreedomMarginFeeAllocations } from '../domain/freedomMarginFees';
import { buildClosedHistoryFeeAuditUpdate } from '../domain/closedHistoryFeeAudit';
import { getLatestClosedTradeDate, getLatestClosedTradeCheckpoint } from '../domain/tradeHistorySync';
import type { BrokerAdapter } from '../types/broker';
import type { PortfolioState } from '../types/portfolio';
import type { PortfolioStore } from '../store/portfolioStore';
import type { SessionIdentityGuard } from '../utils/sessionIdentityGuard';
import type { TradesHistorySyncMode, TradesHistorySyncSource } from './tradesHistorySyncRuntime';
import type { SyncOptions, CloudHistoryPushOptions } from './cloudStateSyncRuntime';
import type { ClosedHistorySnapshot } from './storage';
import type { logSafeDiagnostic } from './safeDiagnostics';

export interface AdminClosedHistorySyncOperationDependencies {
  getAccountRole: () => 'admin' | 'guest' | null;
  getAccountId: () => string | null;
  sessionGuard: Pick<SessionIdentityGuard, 'capture' | 'isCurrent'>;
  brokerAdapter: BrokerAdapter;
  pullCloudHistory: (secret?: string, options?: Pick<SyncOptions, 'isCurrentSession' | 'onEncryptionMigrationFailure'>) => Promise<ClosedHistorySnapshot | null>;
  pushCloudHistory: (history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[] }, secret?: string, knownRevision?: number, options?: CloudHistoryPushOptions) => Promise<boolean>;
  clearFreedomCashflowCache: () => void;
  loadSavedHistory: () => ClosedHistorySnapshot;
  saveSavedHistory: (history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[] }) => Promise<boolean>;
  savePortfolioStateSnapshot: (state: PortfolioState) => boolean;
  hasFreedomCashflowHistoryBaseline: (accountId: string) => boolean;
  markFreedomCashflowHistoryBaseline: (accountId: string) => boolean;
  getFreedomCashflowTradeCheckpoint: (accountId: string) => string | null;
  markFreedomCashflowTradeCheckpoint: (accountId: string, checkpoint: string) => boolean;
  store: Pick<PortfolioStore, 'getState' | 'commitClosedHistoryFeeSync' | 'restoreInMemorySnapshot'>;
  onStateUpdated: (state: PortfolioState) => void;
  onEncryptionMigrationFailure: () => void;
  logAppMessage: (message: string) => void;
  logSafeDiagnostic: typeof logSafeDiagnostic;
}

/** Owns cloud/local history merging, fee allocation, journal audit, rollback and checkpoint ordering. */
export function createAdminClosedHistorySyncOperation(
  dependencies: AdminClosedHistorySyncOperationDependencies
): (mode: TradesHistorySyncMode, source: TradesHistorySyncSource, forceRefresh?: boolean) => Promise<boolean> {
  return async function performAdminClosedHistorySync(mode, source, forceRefresh = false): Promise<boolean> {
    const accountId = dependencies.getAccountId() || '';
    const session = dependencies.sessionGuard.capture();
    const isCurrentSession = () =>
      dependencies.getAccountRole() === 'admin' &&
      Boolean(accountId) &&
      session !== null &&
      dependencies.sessionGuard.isCurrent(session);
    if (!isCurrentSession()) return false;

    try {
      const cloudHistory = await dependencies.pullCloudHistory(undefined, {
        isCurrentSession,
        onEncryptionMigrationFailure: (error) => {
          if (!isCurrentSession()) return;
          dependencies.logSafeDiagnostic('warn', 'closed-history', error);
          dependencies.onEncryptionMigrationFailure();
        }
      });
      if (!isCurrentSession()) return false;

      const savedAtStart = dependencies.loadSavedHistory();
      const currentAtStart = dependencies.store.getState();
      const cloudExecutions = dependencies.brokerAdapter.normalizeExecutions(cloudHistory?.brokerExecutedTrades || [], { source: 'cache' }).data;
      const savedExecutions = dependencies.brokerAdapter.normalizeExecutions(savedAtStart.brokerExecutedTrades, { source: 'cache' }).data;
      const currentExecutions = dependencies.brokerAdapter.normalizeExecutions(currentAtStart.brokerExecutedTrades || [], { source: 'cache' }).data;
      const baselineExecutions = mergeBrokerExecutionHistory(mergeBrokerExecutionHistory(savedExecutions, currentExecutions), cloudExecutions);
      const executionsWithFees = preservePersistedBrokerFeeAllocations(baselineExecutions, [...savedExecutions, ...currentExecutions, ...cloudExecutions]);
      const priorCashflows = mergeFreedomCashflowRows(
        mergeFreedomCashflowRows(
          normalizeSavedFreedomCashflows(savedAtStart.cashflows),
          normalizeSavedFreedomCashflows(currentAtStart.cashflows || [])
        ),
        normalizeSavedFreedomCashflows(cloudHistory?.cashflows || [])
      );

      const hasCashflowBaseline = dependencies.hasFreedomCashflowHistoryBaseline(accountId);
      const latestTradeCheckpoint = getLatestClosedTradeCheckpoint(executionsWithFees, currentAtStart.closedTrades || []) || 'no-trades';
      const previousTradeCheckpoint = dependencies.getFreedomCashflowTradeCheckpoint(accountId);
      const latestCashflowDate = hasCashflowBaseline && !forceRefresh
        ? getFreedomCashflowRefreshStartDate(priorCashflows) || getLatestClosedTradeDate(executionsWithFees, currentAtStart.closedTrades || [])
        : undefined;
      const shouldFetchCashflows = mode === 'refresh' && (
        forceRefresh || source !== 'trades-desk' || !hasCashflowBaseline || latestTradeCheckpoint !== previousTradeCheckpoint
      );
      let fetchedCashflows = priorCashflows;
      if (shouldFetchCashflows) {
        dependencies.clearFreedomCashflowCache();
        const cashflowResponse = await dependencies.brokerAdapter.fetchCashflows(latestCashflowDate);
        if (!isCurrentSession()) return false;
        fetchedCashflows = dependencies.brokerAdapter.normalizeCashflows(cashflowResponse).data;
      }

      const current = dependencies.store.getState();
      const saved = dependencies.loadSavedHistory();
      const latestSavedExecutions = dependencies.brokerAdapter.normalizeExecutions(saved.brokerExecutedTrades, { source: 'cache' }).data;
      const latestCurrentExecutions = dependencies.brokerAdapter.normalizeExecutions(current.brokerExecutedTrades || [], { source: 'cache' }).data;
      const mergedExecutions = preservePersistedBrokerFeeAllocations(
        mergeBrokerExecutionHistory(mergeBrokerExecutionHistory(latestSavedExecutions, latestCurrentExecutions), cloudExecutions),
        [...latestSavedExecutions, ...latestCurrentExecutions, ...cloudExecutions]
      );
      const cloudCashflows = normalizeSavedFreedomCashflows(cloudHistory?.cashflows || []);
      const savedCashflows = normalizeSavedFreedomCashflows(saved.cashflows);
      const currentCashflows = normalizeSavedFreedomCashflows(current.cashflows || []);
      const mergedCashflows = mergeFreedomCashflowRows(
        mergeFreedomCashflowRows(mergeFreedomCashflowRows(savedCashflows, currentCashflows), cloudCashflows),
        fetchedCashflows
      );

      const allocationState = dependencies.store.getState();
      const appClosedTrades = [...(allocationState.closedTrades || [])];
      const allocations = calculateFreedomMarginFeeAllocations(mergedCashflows, mergedExecutions, appClosedTrades, {
        trancheTypes: allocationState.activeTrancheTypes,
        trancheMixes: allocationState.activeTrancheMixes,
        openAppPositions: allocationState.positions
      });
      const updatedExecutions = applyCashflowAllocationsToBrokerExecutions(mergedExecutions, allocations.brokerAllocations, allocations.brokerOpenAllocations);
      const openPositionFeeAllocations = mergedExecutions.length
        ? aggregateOpenBrokerMarginFeeAllocationsByTicker(mergedExecutions, allocations.brokerOpenAllocations)
        : allocations.appOpenAllocations;
      const updatedMarginPositions = applyCashflowAllocationsToMarginPositions(allocationState.positions || {}, openPositionFeeAllocations);
      const updatedClosedTrades = applyCashflowAllocationsToClosedTrades(appClosedTrades, allocations.appAllocations, allocations.appAllocationDetails);
      const feeAuditUpdate = buildClosedHistoryFeeAuditUpdate(
        allocationState.transactionEvents || [], appClosedTrades, updatedClosedTrades, mergedCashflows
      );

      const nextState: Partial<PortfolioState> = {};
      if (JSON.stringify(allocationState.brokerExecutedTrades || []) !== JSON.stringify(updatedExecutions)) nextState.brokerExecutedTrades = updatedExecutions;
      if (JSON.stringify(allocationState.positions || {}) !== JSON.stringify(updatedMarginPositions)) nextState.positions = updatedMarginPositions;
      if (JSON.stringify(allocationState.cashflows || []) !== JSON.stringify(mergedCashflows)) nextState.cashflows = mergedCashflows;

      const previousState = allocationState;
      const closedHistoryChanged = JSON.stringify(appClosedTrades) !== JSON.stringify(feeAuditUpdate.closedTrades);
      const journalChanged = feeAuditUpdate.transactionEvents.length !== (allocationState.transactionEvents || []).length;
      if (feeAuditUpdate.rejectedCount > 0) {
        dependencies.logAppMessage('[Closed History Sync Warning]: Some legacy closed-trade fee updates were retained unchanged because a linked sale event or complete source cashflow evidence was unavailable.');
      }

      if (Object.keys(nextState).length || closedHistoryChanged || journalChanged) {
        const committed = dependencies.store.commitClosedHistoryFeeSync(nextState, feeAuditUpdate.closedTrades, feeAuditUpdate.transactionEvents, false);
        if (!committed) {
          dependencies.logAppMessage('[Closed History Sync Error]: The closed-history fee/audit snapshot could not be committed; prior history was preserved.');
          return false;
        }
      }
      if (!isCurrentSession()) return false;

      const persisted = dependencies.savePortfolioStateSnapshot(dependencies.store.getState());
      if (!persisted) {
        if (isCurrentSession()) {
          dependencies.store.restoreInMemorySnapshot(previousState);
          dependencies.onStateUpdated(dependencies.store.getState());
        }
        dependencies.logAppMessage('[Closed History Sync Error]: Could not persist the local portfolio snapshot; cloud history was not changed.');
        return false;
      }

      dependencies.onStateUpdated(dependencies.store.getState());
      if (!isCurrentSession()) return false;

      const mergedHistory = { brokerExecutedTrades: updatedExecutions, cashflows: mergedCashflows };
      const localHistorySaved = await dependencies.saveSavedHistory(mergedHistory);
      if (!localHistorySaved) {
        dependencies.logAppMessage('[Closed History Cache Warning]: Local IndexedDB history cache could not be updated; the encrypted cloud-history checkpoint will still be attempted.');
      }
      const normalizedCloudHistory = cloudHistory ? { brokerExecutedTrades: cloudExecutions, cashflows: cloudCashflows } : null;
      if ((!normalizedCloudHistory || JSON.stringify(mergedHistory) !== JSON.stringify(normalizedCloudHistory)) &&
          (updatedExecutions.length > 0 || mergedCashflows.length > 0)) {
        const pushed = await dependencies.pushCloudHistory(mergedHistory, undefined, undefined, { isCurrentSession });
        if (!isCurrentSession()) return false;
        if (!pushed) {
          dependencies.logAppMessage('[Closed History Sync Warning]: Local cashflows and trades are saved, but the cloud history checkpoint was not confirmed.');
          return false;
        }
      }

      if (shouldFetchCashflows) {
        if (!hasCashflowBaseline && !dependencies.markFreedomCashflowHistoryBaseline(accountId)) {
          dependencies.logAppMessage('[Closed History Sync Warning]: Cashflows are saved, but the completed-history baseline could not be recorded; the next sync will retry a full read.');
          return false;
        }
        if (!dependencies.markFreedomCashflowTradeCheckpoint(accountId, latestTradeCheckpoint)) {
          dependencies.logAppMessage('[Closed History Sync Warning]: Cashflows are saved, but the latest trade checkpoint could not be recorded; the next refresh will retry.');
          return false;
        }
      }
      return true;
    } catch (error) {
      if (isCurrentSession()) dependencies.logSafeDiagnostic('warn', 'closed-history', error);
      return false;
    }
  };
}
