import { emitBrokerEvent } from './brokerEventBus';
import { brokerAdapterRegistry } from './brokerAdapters/registry';
import type {
  BrokerAdapter,
  BrokerExecutionRequestPriority,
  BrokerDataQualityIssue,
  BrokerDataSnapshot,
  BrokerSnapshotQuality
} from '../types/broker';
import {
  hasFreedomTradeHistoryBaseline,
  loadSavedHistory,
  markFreedomTradeHistoryBaseline,
  restoreGatewaySecret
} from './storage';
import type { BrokerEventEmitter } from './portfolioBrokerRefreshRuntime';
import type { ActiveOrdersRefreshDependencies } from './activeOrdersRefresh';
import { refreshActiveOrders } from './activeOrdersRefresh';
import type { FreedomActiveOrder, FreedomPortfolioSnapshot } from './freedomAccountContracts';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { SessionIdentityToken } from '../utils/sessionIdentityGuard';
import { getSessionIdentityRequestKey } from '../utils/sessionIdentityGuard';
import {
  mergeBrokerExecutionHistory,
  preservePersistedBrokerFeeAllocations
} from '../domain/closedHistoryFees';
import { getLatestClosedTradeDate } from '../domain/tradeHistorySync';
import { logSafeDiagnostic } from './safeDiagnostics';
import {
  getFreedomAccountStreamSnapshotRevision,
  hasFreedomAccountStreamSnapshot,
  isFreedomAccountStreamConnected
} from './freedomAccountStreamHealth';

export const RECENT_EXECUTION_HISTORY_READ_REUSE_MS = 3_000;
const MAX_RECENT_EXECUTION_HISTORY_READS = 32;

export interface PortfolioBrokerDataRuntimeDependencies {
  /** Start the app-owned persistent account stream before one-shot REST fallbacks. */
  startAccountStream?: (sessionKey: string) => Promise<boolean> | boolean;
  /** Maximum time startup broker reads wait for the persistent socket before using REST. */
  accountStreamStartupGraceMs?: number;
  /** Current account ID is captured by the caller for the active account session. */
  getAccountId: () => string;
  /** Session-generation guard; all asynchronous boundaries recheck it. */
  isSessionCurrent: (session: SessionIdentityToken) => boolean;
  /** Provider adapter can be replaced in tests or when another broker is enabled. */
  brokerAdapter?: BrokerAdapter;
  /** Optional overrides keep provider/storage boundaries directly testable. */
  restoreGatewaySecret?: () => Promise<string>;
  fetchAccountInfo?: (forceRest?: boolean) => Promise<unknown>;
  normalizeAccountInfo?: (response: unknown) => FreedomPortfolioSnapshot;
  fetchExecutedTrades?: (fromDate?: string, priority?: BrokerExecutionRequestPriority) => Promise<unknown>;
  normalizeExecutedTrades?: (response: unknown) => FreedomExecutedTrade[];
  loadSavedBrokerExecutions?: () => FreedomExecutedTrade[];
  getCurrentBrokerExecutions: () => FreedomExecutedTrade[];
  getClosedTrades: () => readonly unknown[];
  hasHistoryBaseline?: (accountId: string) => boolean;
  markHistoryBaseline?: (accountId: string) => boolean;
  setBrokerExecutions: (executions: FreedomExecutedTrade[]) => void;
  fetchActiveOrders?: () => Promise<unknown>;
  normalizeActiveOrders?: (response: unknown) => FreedomActiveOrder[];
  normalizeOrderFills?: (response: unknown) => FreedomExecutedTrade[];
  refreshOrders?: (
    dependencies: ActiveOrdersRefreshDependencies<unknown, FreedomActiveOrder>
  ) => Promise<void>;
  emit?: BrokerEventEmitter;
  logError?: (message: string, error: unknown) => void;
  /** Injectable clock for short successful-read reuse tests. */
  now?: () => number;
}

export interface PortfolioBrokerDataRuntime {
  loadFreedomAccount: (session: SessionIdentityToken, forceRest?: boolean) => Promise<boolean>;
  refreshAccountInfo: (session: SessionIdentityToken, forceRest?: boolean) => Promise<boolean>;
  loadExecutedTrades: (session: SessionIdentityToken, priority?: BrokerExecutionRequestPriority) => Promise<boolean>;
  /** Waitable history catch-up; interactive Manual Sync bypasses stream/recent-read shortcuts. */
  refreshExecutedTrades: (session: SessionIdentityToken, priority?: BrokerExecutionRequestPriority) => Promise<boolean>;
  loadActiveOrders: (session: SessionIdentityToken) => Promise<boolean>;
}

/**
 * Owns administrator broker read workflows. The app injects its account session
 * guard and single portfolio-store boundary; this runtime owns request
 * coalescing, provider sequencing, fee-safe history merging, and broker events.
 */
export function createPortfolioBrokerDataRuntime(
  dependencies: PortfolioBrokerDataRuntimeDependencies
): PortfolioBrokerDataRuntime {
  const accountRequests = new Map<string, Promise<boolean>>();
  const tradesRequests = new Map<string, Promise<boolean>>();
  const activeOrdersRequests = new Map<string, Promise<boolean>>();
  const accountStreamStartRequests = new Map<string, Promise<boolean>>();
  const recentSuccessfulTradesReads = new Map<string, { fromDate?: string; completedAt: number }>();
  const now = dependencies.now || Date.now;
  const requestedStreamStartupGraceMs = dependencies.accountStreamStartupGraceMs ?? 1_200;
  const streamStartupGraceMs = Number.isFinite(requestedStreamStartupGraceMs)
    ? Math.max(0, Math.min(5_000, requestedStreamStartupGraceMs))
    : 1_200;
  const emit = dependencies.emit || emitBrokerEvent;
  const refreshOrders = dependencies.refreshOrders || refreshActiveOrders;
  const restoreSecret = dependencies.restoreGatewaySecret || restoreGatewaySecret;
  const brokerAdapter = dependencies.brokerAdapter || brokerAdapterRegistry.get('freedom-tradenet');
  const fetchAccountInfo = dependencies.fetchAccountInfo || brokerAdapter.fetchPortfolio;
  const normalizeAccountSnapshot = (response: unknown): BrokerDataSnapshot<FreedomPortfolioSnapshot> => {
    if (dependencies.normalizeAccountInfo) {
      // Preserve the existing injectable test/compatibility seam while making
      // production refreshes consume the complete adapter snapshot contract.
      const data = dependencies.normalizeAccountInfo(response);
      const quality: BrokerSnapshotQuality = !data.loaded
        ? 'partial'
        : data.balances.length === 0 && data.positions.length === 0 ? 'empty' : 'complete';
      return {
        provider: brokerAdapter.provider,
        data,
        quality,
        source: 'rest',
        receivedAt: Date.now(),
        warnings: data.loaded ? [] : ['The broker portfolio snapshot was not loaded.']
      };
    }
    return brokerAdapter.normalizePortfolio(response);
  };

  const toQualityIssue = (snapshot: BrokerDataSnapshot<FreedomPortfolioSnapshot>): BrokerDataQualityIssue => ({
    provider: snapshot.provider,
    quality: snapshot.quality,
    source: snapshot.source,
    receivedAt: snapshot.receivedAt,
    ...(snapshot.observedAt === undefined ? {} : { observedAt: snapshot.observedAt }),
    warnings: [...snapshot.warnings],
    ...(snapshot.positionIntegrityIssues?.length
      ? { positionIntegrityIssues: [...snapshot.positionIntegrityIssues] }
      : {})
  });
  const fetchExecutedTrades = dependencies.fetchExecutedTrades || brokerAdapter.fetchExecutions;
  const normalizeExecutedTrades = dependencies.normalizeExecutedTrades ||
    ((response) => brokerAdapter.normalizeExecutions(response).data);
  const loadSavedBrokerExecutions = dependencies.loadSavedBrokerExecutions ||
    (() => brokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data);
  const hasHistoryBaseline = dependencies.hasHistoryBaseline || hasFreedomTradeHistoryBaseline;
  const markHistoryBaseline = dependencies.markHistoryBaseline || markFreedomTradeHistoryBaseline;
  const fetchActiveOrders = dependencies.fetchActiveOrders || brokerAdapter.fetchActiveOrders;
  const normalizeActiveOrders = dependencies.normalizeActiveOrders ||
    ((response) => brokerAdapter.normalizeActiveOrders(response).data);
  const normalizeOrderFills = dependencies.normalizeOrderFills ||
    ((response) => brokerAdapter.normalizeExecutionFills(response).data);
  const logError = dependencies.logError || ((_message, error) => logSafeDiagnostic('error', 'broker-data', error));

  /**
   * Share one persistent-stream handshake across all initial broker loaders.
   * If it cannot connect, callers retain their existing REST fallback behavior.
   */
  const ensureAccountStream = (session: SessionIdentityToken): Promise<boolean> => {
    if (!dependencies.startAccountStream || !dependencies.isSessionCurrent(session)) {
      return Promise.resolve(false);
    }
    if (isFreedomAccountStreamConnected(session.identity)) return Promise.resolve(true);

    const requestKey = getSessionIdentityRequestKey(session);
    const existing = accountStreamStartRequests.get(requestKey);
    if (existing) return existing;

    const streamStart = Promise.resolve()
      .then(() => dependencies.startAccountStream!(session.identity))
      .then((started) => started === true)
      .catch((error) => {
        if (dependencies.isSessionCurrent(session)) {
          logError('Unable to establish the persistent TradeNet account stream; continuing with REST fallback.', error);
        }
        return false;
      });
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const startupDeadline = new Promise<boolean>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(false), streamStartupGraceMs);
    });
    const request = Promise.race([streamStart, startupDeadline])
      .finally(() => {
        if (timeoutHandle !== null) clearTimeout(timeoutHandle);
        if (accountStreamStartRequests.get(requestKey) === request) {
          accountStreamStartRequests.delete(requestKey);
        }
      });
    accountStreamStartRequests.set(requestKey, request);
    return request;
  };

  const loadFreedomAccount = async (
    session: SessionIdentityToken,
    forceRest = false
  ): Promise<boolean> => {
    if (!dependencies.isSessionCurrent(session)) return false;
    const sessionRequestKey = getSessionIdentityRequestKey(session);
    const forceRequestKey = `${sessionRequestKey}:force`;
    const requestKey = forceRest ? forceRequestKey : sessionRequestKey;
    const existing = accountRequests.get(requestKey) ??
      (!forceRest ? accountRequests.get(forceRequestKey) : undefined);
    if (existing) return existing;

    // A forced review refresh must not join a normal stream-first request that
    // can complete without reading a new broker snapshot. Let that request
    // settle, then take a fresh REST observation under the same session guard.
    const pendingNormalRequest = forceRest ? accountRequests.get(sessionRequestKey) : undefined;
    const request = (async () => {
      if (pendingNormalRequest) await pendingNormalRequest.catch(() => false);
      if (!dependencies.isSessionCurrent(session)) return false;
      if (!forceRest && hasFreedomAccountStreamSnapshot(session.identity, 'portfolio')) {
        emit('broker:account-info-refresh-complete');
        return true;
      }

      const streamRevisionAtStart = getFreedomAccountStreamSnapshotRevision(session.identity, 'portfolio');
      // Preserve the synchronous refresh-start event for current UI subscribers.
      emit('broker:account-info-refreshing');
      await ensureAccountStream(session);
      if (!dependencies.isSessionCurrent(session)) return false;
      if (!forceRest && hasFreedomAccountStreamSnapshot(session.identity, 'portfolio')) {
        emit('broker:account-info-refresh-complete');
        return true;
      }
      const secret = await restoreSecret();
      if (!secret.trim()) throw new Error('Gateway Secret is not available.');
      if (!dependencies.isSessionCurrent(session)) return false;
      const response = await fetchAccountInfo(forceRest);
      if (!dependencies.isSessionCurrent(session)) return false;

      // A newer validated stream event wins over this REST response, but the
      // snapshot already present when an explicit refresh began must not make
      // the REST request a no-op.
      if (getFreedomAccountStreamSnapshotRevision(session.identity, 'portfolio') > streamRevisionAtStart) {
        emit('broker:account-info-refresh-complete');
        return true;
      }

      const brokerSnapshot = normalizeAccountSnapshot(response);
      if (!dependencies.isSessionCurrent(session)) return false;
      if (getFreedomAccountStreamSnapshotRevision(session.identity, 'portfolio') > streamRevisionAtStart) {
        emit('broker:account-info-refresh-complete');
        return true;
      }

      if (brokerSnapshot.quality === 'partial' || brokerSnapshot.data.loaded !== true) {
        emit('broker:account-info-error', toQualityIssue(brokerSnapshot));
        return false;
      }

      emit('broker:account-info', brokerSnapshot.data);
      emit('broker:account-info-snapshot', brokerSnapshot);
      return true;
    })();

    accountRequests.set(requestKey, request);
    try {
      return await request;
    } finally {
      if (accountRequests.get(requestKey) === request) accountRequests.delete(requestKey);
    }
  };

  const refreshAccountInfo = async (
    session: SessionIdentityToken,
    forceRest = false
  ): Promise<boolean> => {
    try {
      return await loadFreedomAccount(session, forceRest);
    } catch {
      // An old account's rejection must never mark the next account's snapshot stale.
      if (dependencies.isSessionCurrent(session)) emit('broker:account-info-error');
      return false;
    }
  };

  const loadExecutedTrades = async (
    session: SessionIdentityToken,
    requestPriority: BrokerExecutionRequestPriority = 'background',
    forceRest = false
  ): Promise<boolean> => {
    if (!dependencies.isSessionCurrent(session)) return false;
    const accountId = dependencies.getAccountId();
    const hasCompleteBaseline = hasHistoryBaseline(accountId);
    // Manual Sync may request one bounded catch-up only after a complete baseline
    // exists. Initial backfills continue to share the ordinary startup request.
    const forceProviderRefresh = forceRest && hasCompleteBaseline;
    // Give the account and active-orders snapshots the shared bounded stream
    // startup grace before the execution-history request. The initial complete
    // history baseline is still mandatory when no saved baseline exists, even
    // when the live orders channel delivered a current snapshot during startup.
    await ensureAccountStream(session);
    if (!dependencies.isSessionCurrent(session)) return false;
    const publishCachedExecutions = (): boolean => {
      if (!dependencies.isSessionCurrent(session)) return false;
      const cachedExecutions = mergeBrokerExecutionHistory(
        loadSavedBrokerExecutions(),
        dependencies.getCurrentBrokerExecutions()
      );
      emit('broker:executed-trades', cachedExecutions);
      return true;
    };
    if (hasCompleteBaseline && hasFreedomAccountStreamSnapshot(session.identity, 'orders') && !forceProviderRefresh) return publishCachedExecutions();
    const sessionRequestKey = getSessionIdentityRequestKey(session);
    // A foreground desk read must not inherit an already-queued background
    // incremental read for the same completed baseline. Keep initial full
    // backfills coalesced, but split priority slots after baseline hydration.
    const requestKey = forceProviderRefresh
      ? `${sessionRequestKey}:manual-rest`
      : hasCompleteBaseline
        ? `${sessionRequestKey}:${requestPriority}`
        : sessionRequestKey;
    const existing = tradesRequests.get(requestKey);
    if (existing) return existing;

    const request = (async (): Promise<boolean> => {
      try {
        // Restore the encrypted Gateway Secret before any provider request.
        const secret = await restoreSecret();
        if (!dependencies.isSessionCurrent(session)) return false;
        if (!secret.trim()) {
          emit('broker:executed-trades-error');
          return false;
        }
        if (hasCompleteBaseline && hasFreedomAccountStreamSnapshot(session.identity, 'orders') && !forceProviderRefresh) return publishCachedExecutions();

        const savedExecutions = loadSavedBrokerExecutions();
        const currentExecutions = dependencies.getCurrentBrokerExecutions();
        const currentExecutionsAtStart = currentExecutions.map((execution) => ({
          id: execution.id == null ? '' : String(execution.id),
          snapshot: JSON.stringify(execution)
        }));
        const ordersRevisionAtStart = getFreedomAccountStreamSnapshotRevision(session.identity, 'orders');
        const fromDate = hasCompleteBaseline
          ? getLatestClosedTradeDate(
            [...savedExecutions, ...currentExecutions],
            dependencies.getClosedTrades()
          )
          : undefined;

        if (hasCompleteBaseline && !forceProviderRefresh && requestPriority === 'background') {
          const recent = recentSuccessfulTradesReads.get(sessionRequestKey);
          if (recent && recent.fromDate === fromDate) {
            const age = now() - recent.completedAt;
            if (age >= 0 && age < RECENT_EXECUTION_HISTORY_READ_REUSE_MS) {
              // Reuse only the timestamp/cursor; publish the latest merged local snapshot.
              return publishCachedExecutions();
            }
          }
          if (recent) recentSuccessfulTradesReads.delete(sessionRequestKey);
        }

        const response = await fetchExecutedTrades(fromDate, requestPriority);
        if (!dependencies.isSessionCurrent(session)) return false;

        const normalizedPage = normalizeExecutedTrades(response);
        if (!dependencies.isSessionCurrent(session)) return false;

        // A bounded provider response is never an authoritative replacement for
        // local history. Preserve app-calculated fee allocations before merging.
        const latestSavedExecutions = loadSavedBrokerExecutions();
        const latestCurrentExecutions = dependencies.getCurrentBrokerExecutions();
        const retainedExecutions = [...latestSavedExecutions, ...latestCurrentExecutions];
        const normalizedPageWithFees = preservePersistedBrokerFeeAllocations(
          normalizedPage,
          retainedExecutions
        );
        const liveOrdersAdvanced = getFreedomAccountStreamSnapshotRevision(session.identity, 'orders') > ordersRevisionAtStart;
        const initialCurrentById = new Map<string, string>(
          currentExecutionsAtStart.map((execution) => [execution.id, execution.snapshot] as [string, string])
        );
        const liveUpdatedExecutions = liveOrdersAdvanced
          ? latestCurrentExecutions.filter((execution) => {
            const id = execution.id == null ? '' : String(execution.id);
            return id && initialCurrentById.get(id) !== JSON.stringify(execution);
          })
          : [];
        const providerMergedHistory = mergeBrokerExecutionHistory(retainedExecutions, normalizedPageWithFees);
        // If a newer validated account-stream event landed during REST, overlay
        // only the changed live execution rows so a stale provider page cannot win.
        const mergedTrades = liveUpdatedExecutions.length > 0
          ? mergeBrokerExecutionHistory(providerMergedHistory, liveUpdatedExecutions)
          : providerMergedHistory;
        dependencies.setBrokerExecutions(mergedTrades);

        if (!hasCompleteBaseline) {
          const persistedCount = loadSavedBrokerExecutions().length;
          if (mergedTrades.length === 0 || persistedCount >= mergedTrades.length) {
            markHistoryBaseline(accountId);
          }
        }

        if (!dependencies.isSessionCurrent(session)) return false;
        // Broker executions remain separate from app-owned ClosedTrade rows.
        const completedAt = now();
        emit('broker:executed-trades-refresh-complete', {
          source: 'rest',
          completedAt,
          sessionIdentity: session.identity
        });
        emit('broker:executed-trades', mergedTrades);
        if (hasCompleteBaseline && !forceProviderRefresh && requestPriority === 'background') {
          recentSuccessfulTradesReads.delete(sessionRequestKey);
          recentSuccessfulTradesReads.set(sessionRequestKey, { fromDate, completedAt });
          if (recentSuccessfulTradesReads.size > MAX_RECENT_EXECUTION_HISTORY_READS) {
            const oldestSessionKey = recentSuccessfulTradesReads.keys().next().value;
            if (oldestSessionKey !== undefined) recentSuccessfulTradesReads.delete(oldestSessionKey);
          }
        }
        return true;
      } catch (error) {
        if (!dependencies.isSessionCurrent(session)) return false;
        logError('Unable to load TradeNet executed trades:', error);
        emit('broker:executed-trades-error');
        return false;
      }
    })();

    tradesRequests.set(requestKey, request);
    try {
      return await request;
    } finally {
      if (tradesRequests.get(requestKey) === request) tradesRequests.delete(requestKey);
    }
  };

  const loadActiveOrders = async (session: SessionIdentityToken): Promise<boolean> => {
    if (!dependencies.isSessionCurrent(session)) return false;
    await ensureAccountStream(session);
    if (!dependencies.isSessionCurrent(session)) return false;
    if (hasFreedomAccountStreamSnapshot(session.identity, 'orders')) return true;
    const requestKey = getSessionIdentityRequestKey(session);
    const existing = activeOrdersRequests.get(requestKey);
    if (existing) return existing;

    const streamRevisionAtStart = getFreedomAccountStreamSnapshotRevision(session.identity, 'orders');
    let succeeded = false;
    let orderStreamFills: FreedomExecutedTrade[] = [];
    const fetchActiveOrdersAndCaptureFills = async (): Promise<unknown> => {
      if (hasFreedomAccountStreamSnapshot(session.identity, 'orders')) return { streamConnected: true };
      const response = await fetchActiveOrders();
      if (dependencies.isSessionCurrent(session)) {
        orderStreamFills = normalizeOrderFills(response);
      }
      return response;
    };
    const request = (async () => {
      await refreshOrders({
        restoreGatewaySecret: restoreSecret,
        isCurrent: () => dependencies.isSessionCurrent(session),
        fetchActiveOrders: fetchActiveOrdersAndCaptureFills,
        normalizeActiveOrders,
        onSuccess: (orders) => {
          if (!dependencies.isSessionCurrent(session)) return;
          succeeded = true;
          if (hasFreedomAccountStreamSnapshot(session.identity, 'orders')) return;
          // Do not replay a cached one-shot snapshot after a newer live orders
          // event has already updated the canonical order and fill stores.
          if (
            getFreedomAccountStreamSnapshotRevision(session.identity, 'orders') > streamRevisionAtStart ||
            hasFreedomAccountStreamSnapshot(session.identity, 'orders')
          ) return;
          emit('broker:active-orders', orders);

          // The authenticated orders event embeds completed executions in each
          // order's trade[] list. Merge only new TradeNet trade IDs into the
          // canonical history, preserving app-calculated fee allocations.
          if (orderStreamFills.length > 0 && dependencies.isSessionCurrent(session)) {
            const retainedExecutions = [
              ...loadSavedBrokerExecutions(),
              ...dependencies.getCurrentBrokerExecutions()
            ];
            const knownIds = new Set(retainedExecutions.map((trade) => String(trade.id)));
            const newFills = orderStreamFills.filter((trade) => !knownIds.has(String(trade.id)));
            if (newFills.length > 0) {
              const fillsWithPersistedFees = preservePersistedBrokerFeeAllocations(
                newFills,
                retainedExecutions
              );
              const mergedTrades = mergeBrokerExecutionHistory(
                retainedExecutions,
                fillsWithPersistedFees
              );
              if (dependencies.isSessionCurrent(session)) {
                dependencies.setBrokerExecutions(mergedTrades);
                emit('broker:executed-trades', mergedTrades);
              }
            }
          }
        },
        onError: () => {
          if (!dependencies.isSessionCurrent(session)) return;
          succeeded = false;
          emit('broker:active-orders-error');
        },
        logError: (error) => {
          if (dependencies.isSessionCurrent(session)) {
            logError('Unable to load active TradeNet orders:', error);
          }
        }
      });
      return succeeded;
    })();

    activeOrdersRequests.set(requestKey, request);
    try {
      return await request;
    } finally {
      if (activeOrdersRequests.get(requestKey) === request) activeOrdersRequests.delete(requestKey);
    }
  };

  return {
    loadFreedomAccount,
    refreshAccountInfo,
    loadExecutedTrades: (session, priority) => loadExecutedTrades(session, priority),
    // Interactive catch-up (Manual Sync) must bypass cached/read shortcuts.
    // Scheduled background catch-up keeps the connected-stream and recent-read paths.
    refreshExecutedTrades: (session, priority = 'interactive') =>
      loadExecutedTrades(session, priority, priority === 'interactive'),
    loadActiveOrders
  };
}
