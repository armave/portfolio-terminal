import { calculatePostSaleBalanceFloorHorizon, MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS } from '../domain/portfolio';
import { getPortfolioNetSaleProceeds, getPortfolioProjectionTickers } from '../domain/portfolioSelectors';
import { DEFAULT_PORTFOLIO_SETTINGS } from '../domain/portfolioSettings';
import { isValidFreeCashInput, isValidSignedAccountBalance } from '../domain/portfolioValuation';
import { formatUSD } from '../utils/formatters';

import { createPortfolioEquitySyncRuntime } from '../services/portfolioEquitySyncRuntime';
import { calculatePortfolioValuation } from '../domain/portfolioValuation';
import type { SessionIdentityToken } from '../utils/sessionIdentityGuard';
import type { MarketHistoryRequest, MarketHistoryResult } from '../services/marketDataContracts';


import { fetchYahooDeepStockData } from '../services/api';
import { calculateTargetUpsidePercent } from '../features/quotes/sentiment';
import { isCurrentMarketInsightsTicker } from '../domain/portfolioSelectors';


import { createBrokerNetAssetsHistoryRuntime } from '../services/brokerNetAssetsHistoryRuntime';
import { getLatestRolloverTimestamp, getRolloverTimestampForLocalDate, getZonedDateParts, shiftCalendarDate } from '../domain/rolloverCalendar';
import { calculateProjectedDebt, calculateMarginInterest } from '../domain/portfolio';
import type { BrokerAssumptions } from '../types/portfolio';
import { getPortfolioPerformancePeriodPreference } from '../services/storage';
import { parseFreedomCashflowDate } from '../domain/freedomCashflows';
import { buildNetAssetsPeriodBounds } from '../domain/portfolioNetAssetsChart';
import { resolveBrokerNetAssetsHistoryStartDate } from '../domain/brokerNetAssetsHistory';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { FreedomAccountStreamRuntime } from '../services/freedomAccountStreamRuntime';
import type { FreedomQuoteStreamRuntime } from '../services/freedomQuoteStreamRuntime';
import type { FreedomAccountStreamAppDependencies } from '../services/freedomAccountStreamAppRuntime';
import type { FreedomQuoteStreamAppRuntimeDependencies } from '../services/freedomQuoteStreamAppRuntime';
import { setFreedomQuoteStreamStatus } from '../services/freedomQuoteStreamStatus';
import { launchBackgroundTask } from '../services/launchBackgroundTask';
import type { PortfolioState, BrokerNetAssetsObservation, QuoteDetails } from '../types/portfolio';
import { refreshTrackedQuotes, QUOTE_SNAPSHOT_SUCCESS_TTL_MS, QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS, type RecordTrackedPrice } from '../services/quotePolling';
import { createQuoteRefreshCoordinator } from '../services/quoteRefreshCoordinator';
import { refreshBrokerSnapshotsInPriorityOrder } from '../services/portfolioBrokerRequestRuntime';
import { recordFreedomAccountRestProbeResult, resolveFreedomAccountRefreshMode } from '../services/freedomAccountStreamHealth';
import { clearFreedomTradeNetStreamSnapshotCache } from '../services/api';

export interface NetAssetsBackfillStatus {
  syncing: boolean;
  remainingCount: number;
}

export interface MarketDataStatusStore {
  getStatus(): NetAssetsBackfillStatus;
  setStatus(status: NetAssetsBackfillStatus): void;
  subscribe(listener: (status: NetAssetsBackfillStatus) => void): () => void;
}

export function createMarketDataStatusStore(
  initialStatus: NetAssetsBackfillStatus = { syncing: false, remainingCount: 0 }
): MarketDataStatusStore {
  let status = initialStatus;
  const listeners = new Set<(status: NetAssetsBackfillStatus) => void>();
  return {
    getStatus: () => status,
    setStatus: (next) => {
      if (status.syncing === next.syncing && status.remainingCount === next.remainingCount) return;
      status = next;
      for (const listener of [...listeners]) listener(status);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      listener(status);
      return () => listeners.delete(listener);
    }
  };
}

interface NetAssetsPeriodChange {
  period: 'week' | 'month' | 'quarter' | 'half-year' | 'ytd' | 'year' | 'three-years' | 'all' | 'custom';
  startDate?: string;
  endDate?: string;
}

export interface MarketDataControllerDependencies {
  refreshLivePrices(force?: boolean): Promise<unknown>;
  startFreedomAccountStream(sessionKey: string): Promise<boolean>;
  syncBrokerNetAssetsHistory(): Promise<unknown>;
  status: MarketDataStatusStore;
  onNetAssetsPeriodChanged(change: NetAssetsPeriodChange): void;
  setQuoteRefreshInterval(intervalMs: string): number;
  refreshNow(): Promise<unknown>;
  loadMarketHistory?: (request: MarketHistoryRequest) => Promise<MarketHistoryResult>;
}

export interface MarketDataController {
  refreshLivePrices(force?: boolean): Promise<unknown>;
  startFreedomAccountStream(sessionKey: string): Promise<boolean>;
  syncBrokerNetAssetsHistory(): Promise<unknown>;
  getNetAssetsBackfillStatus(): NetAssetsBackfillStatus;
  subscribeNetAssetsBackfillStatus(listener: (status: NetAssetsBackfillStatus) => void): () => void;
  onNetAssetsPeriodChanged(change: NetAssetsPeriodChange): void;
  setQuoteRefreshInterval(intervalMs: string): Promise<number>;
  refreshNow(): Promise<unknown>;
  loadMarketHistory(request: MarketHistoryRequest): Promise<MarketHistoryResult>;
}

export function createMarketDataController(
  dependencies: MarketDataControllerDependencies
): MarketDataController {
  return {
    refreshLivePrices: (force) => dependencies.refreshLivePrices(force),
    startFreedomAccountStream: (sessionKey) => dependencies.startFreedomAccountStream(sessionKey),
    syncBrokerNetAssetsHistory: () => dependencies.syncBrokerNetAssetsHistory(),
    getNetAssetsBackfillStatus: () => dependencies.status.getStatus(),
    subscribeNetAssetsBackfillStatus: (listener) => dependencies.status.subscribe(listener),
    onNetAssetsPeriodChanged: (change) => dependencies.onNetAssetsPeriodChanged(change),
    setQuoteRefreshInterval: async (intervalMs) => dependencies.setQuoteRefreshInterval(intervalMs),
    refreshNow: () => dependencies.refreshNow(),
    loadMarketHistory: (request) => dependencies.loadMarketHistory
      ? dependencies.loadMarketHistory(request)
      : Promise.reject(new Error('Daily market history archive is unavailable.'))
  };
}


export interface TradeNetStreamControllerDependencies {
  getCurrentSessionKey(): string;
  isAdmin(): boolean;
  createAccountTicket: FreedomAccountStreamAppDependencies['createTicket'];
  buildAccountSocketUrl: FreedomAccountStreamAppDependencies['buildSocketUrl'];
  loadSavedBrokerExecutions: () => FreedomExecutedTrade[];
  getCurrentBrokerExecutions: () => FreedomExecutedTrade[];
  createQuoteTicket: FreedomQuoteStreamAppRuntimeDependencies['createTicket'];
  buildQuoteSocketUrl: FreedomQuoteStreamAppRuntimeDependencies['buildSocketUrl'];
  nextRequestSequence: FreedomQuoteStreamAppRuntimeDependencies['nextRequestSequence'];
  recordQuote: FreedomQuoteStreamAppRuntimeDependencies['recordQuote'];
  renderAfterUpdate: FreedomQuoteStreamAppRuntimeDependencies['renderAfterUpdate'];
  logAppMessage(message: string): void;
  logStreamWarning(message?: unknown): void;
  showBlockedNotice(message: string): void;
  launchBackgroundTask?: typeof launchBackgroundTask;
  now?: () => number;
  loadAccountStreamRuntime?: (
    configuration: FreedomAccountStreamAppDependencies
  ) => Promise<FreedomAccountStreamRuntime>;
  loadQuoteStreamRuntime?: (
    configuration: FreedomQuoteStreamAppRuntimeDependencies
  ) => Promise<FreedomQuoteStreamRuntime>;
}

export interface TradeNetStreamController {
  getAccountStreamRuntime(): Promise<FreedomAccountStreamRuntime>;
  getQuoteStreamRuntime(): Promise<FreedomQuoteStreamRuntime>;
  startAccountStreamForSession(sessionKey: string): Promise<boolean>;
  ensureAccountStreamStarted(sessionKey: string): Promise<boolean>;
  startQuoteStream(tickers: string[], sessionKey: string): Promise<boolean>;
  stopAccountStream(): void;
  stopQuoteStream(): void;
}

/**
 * Owns lazy TradeNet WebSocket creation and lifecycle for the authenticated
 * account generation. Session checks stay adjacent to the socket start paths
 * so an old account's pending ticket cannot start a stream in a new session.
 */
export function createTradeNetStreamController(
  dependencies: TradeNetStreamControllerDependencies
): TradeNetStreamController {
  let accountRuntimePromise: Promise<FreedomAccountStreamRuntime> | null = null;
  let quoteRuntimePromise: Promise<FreedomQuoteStreamRuntime> | null = null;
  let lastBlockedNoticeAt = 0;
  const now = dependencies.now ?? Date.now;
  const launch = dependencies.launchBackgroundTask ?? launchBackgroundTask;

  const reportLoginBlocked = (message?: string): void => {
    const timestamp = now();
    dependencies.logStreamWarning(message);
    // Account and quote streams can fail together; show one actionable notice.
    if (timestamp - lastBlockedNoticeAt < 30_000) return;
    lastBlockedNoticeAt = timestamp;
    dependencies.showBlockedNotice(
      message || 'TradeNet login is blocked. Use broker password recovery or contact broker support; automatic stream retries are paused until the provider retry window ends.'
    );
  };

  const getAccountStreamRuntime = (): Promise<FreedomAccountStreamRuntime> => {
    if (!accountRuntimePromise) {
      const configuration: FreedomAccountStreamAppDependencies = {
        createTicket: dependencies.createAccountTicket,
        buildSocketUrl: dependencies.buildAccountSocketUrl,
        getCurrentSessionKey: dependencies.getCurrentSessionKey,
        isAdmin: dependencies.isAdmin,
        loadSavedBrokerExecutions: dependencies.loadSavedBrokerExecutions,
        getCurrentBrokerExecutions: dependencies.getCurrentBrokerExecutions,
        onStatus: (status, message) => {
          if (status === 'connected') {
            dependencies.logAppMessage('[System]: Live TradeNet portfolio and orders streams connected.');
          } else if (status === 'reconnecting') {
            dependencies.logStreamWarning(message);
          } else if (status === 'blocked') {
            reportLoginBlocked(message);
          }
        }
      };
      accountRuntimePromise = (dependencies.loadAccountStreamRuntime
        ? dependencies.loadAccountStreamRuntime(configuration)
        : import('../services/freedomAccountStreamAppRuntime').then(({ createFreedomAccountStreamAppRuntime }) =>
          createFreedomAccountStreamAppRuntime(configuration)
        )).catch((error: unknown) => {
          accountRuntimePromise = null;
          throw error;
        });
    }
    return accountRuntimePromise;
  };

  const getQuoteStreamRuntime = (): Promise<FreedomQuoteStreamRuntime> => {
    if (!quoteRuntimePromise) {
      const configuration: FreedomQuoteStreamAppRuntimeDependencies = {
        createTicket: dependencies.createQuoteTicket,
        buildSocketUrl: dependencies.buildQuoteSocketUrl,
        getCurrentSessionKey: dependencies.getCurrentSessionKey,
        nextRequestSequence: dependencies.nextRequestSequence,
        recordQuote: dependencies.recordQuote,
        renderAfterUpdate: dependencies.renderAfterUpdate,
        onStatus: (status, message) => {
          setFreedomQuoteStreamStatus(status, message);
          if (status === 'connected') {
            dependencies.logAppMessage('[System]: Live TradeNet quote stream connected.');
          } else if (status === 'reconnecting') {
            dependencies.logStreamWarning(message);
          } else if (status === 'blocked') {
            reportLoginBlocked(message);
          }
        }
      };
      quoteRuntimePromise = (dependencies.loadQuoteStreamRuntime
        ? dependencies.loadQuoteStreamRuntime(configuration)
        : import('../services/freedomQuoteStreamAppRuntime').then(({ createFreedomQuoteStreamAppRuntime }) =>
          createFreedomQuoteStreamAppRuntime(configuration)
        )).catch((error: unknown) => {
          quoteRuntimePromise = null;
          throw error;
        });
    }
    return quoteRuntimePromise;
  };

  return {
    getAccountStreamRuntime,
    getQuoteStreamRuntime,
    startAccountStreamForSession: async (sessionKey) => {
      const currentSessionKey = dependencies.getCurrentSessionKey();
      if (!dependencies.isAdmin() || !sessionKey.startsWith('admin:') || currentSessionKey !== sessionKey) {
        return false;
      }

      const runtime = await getAccountStreamRuntime();
      if (!dependencies.isAdmin() || dependencies.getCurrentSessionKey() !== sessionKey) return false;
      return runtime.start(sessionKey);
    },
    ensureAccountStreamStarted: async (sessionKey) => {
      const runtime = await getAccountStreamRuntime();
      if (!dependencies.isAdmin() || dependencies.getCurrentSessionKey() !== sessionKey) return false;
      launch(
        () => runtime.start(sessionKey),
        (error) => dependencies.logStreamWarning(error)
      );
      return true;
    },
    startQuoteStream: async (tickers, sessionKey) => {
      const runtime = await getQuoteStreamRuntime();
      if (dependencies.getCurrentSessionKey() !== sessionKey) {
        runtime.stop();
        return true;
      }
      // PONG proves transport liveness, not fresh q data for every symbol.
      // Keep the bounded REST snapshot below as the per-symbol freshness backstop.
      launch(
        () => runtime.start(tickers, sessionKey),
        (error) => dependencies.logStreamWarning(error)
      );
      return runtime.isConnected();
    },
    stopAccountStream: () => {
      if (accountRuntimePromise) {
        void accountRuntimePromise.then((runtime) => runtime.stop()).catch(() => undefined);
      }
    },
    stopQuoteStream: () => {
      if (quoteRuntimePromise) {
        void quoteRuntimePromise.then((runtime) => runtime.stop()).catch(() => undefined);
      }
    }
  };
}


export interface LivePortfolioMarketDataDependencies {
  getPortfolioState(): PortfolioState;
  getAccountRole(): 'admin' | 'guest' | null;
  getAccountSessionKey(): string | null;
  isDocumentHidden(): boolean;
  startAccountStreamForSession(sessionKey: string): Promise<boolean>;
  ensureAccountStreamStarted(sessionKey: string): Promise<boolean>;
  stopAccountStream(): void;
  startQuoteStream(tickers: string[], sessionKey: string): Promise<boolean>;
  stopQuoteStream(): void;
  refreshAccountInfo(force?: boolean): Promise<boolean>;
  refreshActiveOrders(): Promise<boolean>;
  refreshExecutedTrades(): Promise<boolean>;
  pullGuestPortfolioSnapshot(): Promise<boolean>;
  recordTrackedPrice: RecordTrackedPrice;
  saveCurrentState(): void;
  renderBoard(): void;
  logDiagnostic(
    level: 'info' | 'warn' | 'error',
    area: 'broker-stream' | 'market-data' | 'cloud-sync',
    error?: unknown
  ): void;
  logAppMessage(message: string): void;
  refreshTrackedQuotes?: typeof refreshTrackedQuotes;
  now?: () => number;
}

export interface LivePortfolioMarketDataRuntime {
  refreshAllLivePrices(force?: boolean): Promise<boolean>;
  refreshAllLivePricesAfterCurrent(force?: boolean): Promise<boolean>;
  refreshSupplementalPortfolioData(forceAccountRest?: boolean): Promise<boolean>;
}

/** Owns coalesced quote snapshots and role-scoped supplemental broker refreshes. */
export function createLivePortfolioMarketDataRuntime(
  dependencies: LivePortfolioMarketDataDependencies
): LivePortfolioMarketDataRuntime {
  const now = dependencies.now ?? Date.now;
  const refreshQuotes = dependencies.refreshTrackedQuotes ?? refreshTrackedQuotes;
  let guestCloudRefreshInFlight: Promise<boolean> | null = null;

  const performRefreshAllLivePrices = async (force = false): Promise<boolean> => {
    const current = dependencies.getPortfolioState();
    const cashHoldings = current.cashCushion?.holdings;
    const tickers = dependencies.getAccountRole() === 'guest'
      ? Array.from(new Set((current.guestPortfolioSnapshot?.tranches || []).map((tranche) => tranche.ticker)))
      : dependencies.getAccountRole() === 'admin'
        ? Array.from(new Set<string>([
          ...Object.keys(current.positions || {}),
          ...(cashHoldings || []).map((holding) => holding.ticker),
          ...(current.cashStocks || []).map((holding) => holding.ticker)
        ]))
        : [];
    const accountSessionKey = dependencies.getAccountSessionKey() || '';

    if (dependencies.getAccountRole() === 'admin' && accountSessionKey) {
      // Persistent sockets are best-effort transports; REST owns first-render readiness.
      launchBackgroundTask(
        () => dependencies.startAccountStreamForSession(accountSessionKey),
        (error) => dependencies.logDiagnostic('warn', 'broker-stream', error)
      );
    } else {
      dependencies.stopAccountStream();
    }

    if (tickers.length === 0 || !accountSessionKey) {
      dependencies.stopQuoteStream();
      return true;
    }

    try {
      const quoteStreamConnected = await dependencies.startQuoteStream(tickers, accountSessionKey);
      // q outages use the selected quote cadence; a healthy stream keeps the longer catch-up guard.
      const successTtlMs = quoteStreamConnected
        ? QUOTE_SNAPSHOT_SUCCESS_TTL_MS
        : QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS;
      const result = await refreshQuotes(
        tickers,
        now(),
        dependencies.recordTrackedPrice,
        force,
        accountSessionKey,
        now,
        successTtlMs
      );
      if (result.skipped) return true;
      if (result.updatedCount > 0) {
        dependencies.saveCurrentState();
        dependencies.renderBoard();
        dependencies.logDiagnostic('info', 'market-data');
        return true;
      }
      dependencies.logAppMessage('[Warning]: The market quote snapshot returned no usable prices; the last-known-good ticker prices are retained.');
      return false;
    } catch (error) {
      dependencies.logDiagnostic('error', 'market-data', error);
      dependencies.logAppMessage('[Error]: Market quote snapshot failed.');
      return false;
    }
  };

  const quoteRefreshCoordinator = createQuoteRefreshCoordinator(performRefreshAllLivePrices);

  const refreshSupplementalPortfolioData = async (forceAccountRest = false): Promise<boolean> => {
    if (dependencies.isDocumentHidden()) return false;

    if (dependencies.getAccountRole() === 'admin') {
      const sessionKey = dependencies.getAccountSessionKey();
      if (!sessionKey || !sessionKey.startsWith('admin:')) return false;

      if (forceAccountRest) {
        // Margin Intelligence requires a fresh broker observation even when the stream is healthy.
        return dependencies.refreshAccountInfo(true);
      }

      try {
        if (!await dependencies.ensureAccountStreamStarted(sessionKey)) return false;
      } catch (streamError) {
        dependencies.logDiagnostic('warn', 'broker-stream', streamError);
      }

      // Keep signed REST backups active when the authenticated socket is unavailable.
      const refreshMode = resolveFreedomAccountRefreshMode(sessionKey);
      if (refreshMode === 'recover') clearFreedomTradeNetStreamSnapshotCache();
      if (refreshMode === 'recover' || refreshMode === 'fallback' || refreshMode === 'probe') {
        let succeeded: boolean;
        try {
          const results = await refreshBrokerSnapshotsInPriorityOrder({
            accountInfo: () => dependencies.refreshAccountInfo(),
            activeOrders: () => dependencies.refreshActiveOrders(),
            executionHistory: () => dependencies.refreshExecutedTrades()
          });
          succeeded = results.every(Boolean);
        } catch (error) {
          if (refreshMode === 'probe') recordFreedomAccountRestProbeResult(sessionKey, false);
          throw error;
        }
        if (refreshMode === 'probe') recordFreedomAccountRestProbeResult(sessionKey, succeeded);
        return succeeded;
      }
      return true;
    }

    if (dependencies.getAccountRole() === 'guest') {
      // Refresh only the authenticated guest's projection and LOTS ledger.
      if (guestCloudRefreshInFlight) {
        const existingResult = await guestCloudRefreshInFlight;
        return existingResult !== false;
      }
      const request = dependencies.pullGuestPortfolioSnapshot()
        .then(() => quoteRefreshCoordinator.refreshAfterCurrent(true))
        .then((result) => result !== false)
        .catch((error) => {
          dependencies.logDiagnostic('warn', 'cloud-sync', error);
          dependencies.logAppMessage('[Guest Auto Update Warning]: Assigned holdings and LOTS history were not refreshed.');
          return false;
        })
        .finally(() => {
          if (guestCloudRefreshInFlight === request) guestCloudRefreshInFlight = null;
        });
      guestCloudRefreshInFlight = request;
      return await request;
    }

    return false;
  };

  return {
    refreshAllLivePrices: (force = false) => quoteRefreshCoordinator.refresh(force),
    refreshAllLivePricesAfterCurrent: (force = false) => quoteRefreshCoordinator.refreshAfterCurrent(force),
    refreshSupplementalPortfolioData
  };
}


export function getRequiredBrokerNetAssetsHistoryStartDate(
  state: PortfolioState,
  preference = getPortfolioPerformancePeriodPreference()
): string | null {
  const periodBounds = buildNetAssetsPeriodBounds(preference);
  return resolveBrokerNetAssetsHistoryStartDate(
    state.startDate,
    (state.performanceValuations || []).map(snapshot => snapshot.timestamp),
    [
      ...(state.brokerExecutedTrades || []).map(trade =>
        parseFreedomCashflowDate(trade.executedAt)?.timestamp
      ),
      ...(state.cashflows || []).map(cashflow =>
        parseFreedomCashflowDate(cashflow.date)?.timestamp
      ),
      ...(periodBounds ? [periodBounds.startAt] : [])
    ]
  );
}

export interface BrokerNetAssetsHistoryControllerDependencies {
  isAdmin(): boolean;
  getScope(): string | null;
  isScopeCurrent(scope: string): boolean;
  getRequiredStartDate(change?: NetAssetsPeriodChange): string | null;
  getStoredReportDates(): string[];
  getRange(): { startDate: string; endDate: string };
  getHistory(): BrokerNetAssetsObservation[];
  fetchReport: Parameters<typeof createBrokerNetAssetsHistoryRuntime>[0]['fetchReport'];
  fetchStoredHistory: Parameters<typeof createBrokerNetAssetsHistoryRuntime>[0]['fetchStoredHistory'];
  saveHistory(history: BrokerNetAssetsObservation[], scope: string): boolean;
  onStatus(status: NetAssetsBackfillStatus): void;
  scheduleNextBatch(callback: () => void, delayMs: number): () => void;
}

export interface BrokerNetAssetsHistoryController {
  sync(): Promise<unknown>;
  onPeriodChanged(change: NetAssetsPeriodChange): void;
}

/** Keeps broker report history refreshes scoped to the current administrator session. */
export function createBrokerNetAssetsHistoryController(
  dependencies: BrokerNetAssetsHistoryControllerDependencies
): BrokerNetAssetsHistoryController {
  const runtime = createBrokerNetAssetsHistoryRuntime({
    getScope: dependencies.getScope,
    isScopeCurrent: dependencies.isScopeCurrent,
    getRange: dependencies.getRange,
    getHistory: dependencies.getHistory,
    fetchReport: dependencies.fetchReport,
    fetchStoredHistory: dependencies.fetchStoredHistory,
    saveHistory: dependencies.saveHistory,
    onStatus: (_scope, status) => dependencies.onStatus(status),
    minimumRequestIntervalMs: 1_050,
    maxReportsPerBatch: 50,
    scheduleNextBatch: dependencies.scheduleNextBatch
  });

  return {
    sync: () => runtime.sync(),
    onPeriodChanged: (change) => {
      if (!dependencies.isAdmin()) return;
      const requiredStartDate = dependencies.getRequiredStartDate(change);
      if (!requiredStartDate) return;
      const storedDates = dependencies.getStoredReportDates()
        .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
        .sort();
      const earliestStoredDate = storedDates[0];
      if (!earliestStoredDate || requiredStartDate < earliestStoredDate) {
        void runtime.sync();
      }
    }
  };
}


export interface OvernightRolloverControllerDependencies {
  getState(): PortfolioState;
  getRules(): BrokerAssumptions;
  getDailyRate(): number;
  getTotalPortfolioInvested(state: PortfolioState): number;
  setLastRolloverTimestamp(timestamp: number): boolean;
  applyRollover(debt: number, interest: number, timestamp: number, recordAsRealized: boolean): boolean;
  saveState(queueCloudPush: () => Promise<boolean>): void;
  queueCloudPush(): Promise<boolean>;
  notifyInterestAccrued(message: string): void;
  now?: () => number;
}

/** Applies the existing broker-calendar rollover rules without owning store persistence or cloud synchronization. */
export function createOvernightRolloverController(
  dependencies: OvernightRolloverControllerDependencies
): { apply(): boolean } {
  const now = dependencies.now ?? Date.now;
  return {
    apply: () => {
      const timestamp = now();
      const currentTime = new Date(timestamp);
      const currentState = dependencies.getState();
      const rules = dependencies.getRules();

      if (!Number.isFinite(Number(currentState.lastRolloverTimestamp)) ||
          Number(currentState.lastRolloverTimestamp) <= 0) {
        const initialized = dependencies.setLastRolloverTimestamp(getLatestRolloverTimestamp(
          currentTime,
          rules.rolloverHour,
          rules.rolloverMinute,
          rules.rolloverTimeZone
        ));
        if (initialized) dependencies.saveState(dependencies.queueCloudPush);
        return initialized;
      }

      let elapsedCycles = 0;
      const lastRolloverTimestamp = Number(currentState.lastRolloverTimestamp);
      const last = getZonedDateParts(new Date(lastRolloverTimestamp), rules.rolloverTimeZone);
      let rolloverDate = { year: last.year, month: last.month, day: last.day };
      let cursor = getRolloverTimestampForLocalDate(
        rolloverDate.year, rolloverDate.month, rolloverDate.day,
        rules.rolloverHour, rules.rolloverMinute, rules.rolloverTimeZone
      );
      if (cursor <= lastRolloverTimestamp) {
        rolloverDate = shiftCalendarDate(rolloverDate.year, rolloverDate.month, rolloverDate.day, 1);
        cursor = getRolloverTimestampForLocalDate(
          rolloverDate.year, rolloverDate.month, rolloverDate.day,
          rules.rolloverHour, rules.rolloverMinute, rules.rolloverTimeZone
        );
      }
      while (cursor <= timestamp) {
        elapsedCycles++;
        rolloverDate = shiftCalendarDate(rolloverDate.year, rolloverDate.month, rolloverDate.day, 1);
        cursor = getRolloverTimestampForLocalDate(
          rolloverDate.year, rolloverDate.month, rolloverDate.day,
          rules.rolloverHour, rules.rolloverMinute, rules.rolloverTimeZone
        );
      }

      if (elapsedCycles > 0 && Math.abs(currentState.balance) > 0) {
        const currentDebt = Math.abs(currentState.balance);
        const compoundedDebt = calculateProjectedDebt(currentDebt, dependencies.getDailyRate(), elapsedCycles);
        const interestAccrued = calculateMarginInterest(currentDebt, dependencies.getDailyRate(), elapsedCycles);
        const tickers = Object.keys(currentState.positions);
        const totalInvested = dependencies.getTotalPortfolioInvested(currentState);
        const recordAsRealized = tickers.length === 0 || totalInvested === 0;

        if (!dependencies.applyRollover(compoundedDebt, interestAccrued, timestamp, recordAsRealized)) return false;
        const message = `Applied ${elapsedCycles} rollover cycle${elapsedCycles > 1 ? 's' : ''}: accrued interest $${interestAccrued.toFixed(2)}, new margin debt $${compoundedDebt.toFixed(2)}.`;
        dependencies.notifyInterestAccrued(message);
      } else if (elapsedCycles > 0) {
        if (!dependencies.setLastRolloverTimestamp(timestamp)) return false;
        dependencies.saveState(dependencies.queueCloudPush);
      }
      return true;
    }
  };
}


interface AnalystConsensusPresentation {
  text: string;
  title: string;
  className: string;
  label?: string;
  value?: string;
  upsideText?: string;
  upsidePercent?: number;
  upsideTone?: 'positive' | 'negative' | 'neutral';
  analystCount?: number;
}

interface AnalystConsensusControllerDependencies {
  getState(): PortfolioState;
  isInitialQuoteRefreshPending(): boolean;
  publish(presentation: AnalystConsensusPresentation): void;
  translateText(message: string): string;
  logDiagnostic(error: unknown): void;
  now?: () => number;
}

interface AnalystTargetError {
  failedAt: number;
  message: string;
}

/** Owns analyst-target cache freshness, retry and ticker-scoped request coalescing. */
export function createAnalystConsensusController(
  dependencies: AnalystConsensusControllerDependencies
): { render(ticker: string, force?: boolean): void } {
  const now = dependencies.now ?? Date.now;
  const cacheTtlMs = 6 * 60 * 60 * 1_000;
  const retryMs = 5 * 60 * 1_000;
  const staleRetryMs = 5 * 60 * 1_000;
  type AnalystTarget = NonNullable<Awaited<ReturnType<typeof fetchBoardAnalystTarget>>>;
  type AnalystSnapshot = AnalystTarget & { fetchedAt: number; refreshAt: number };
  const snapshots = new Map<string, AnalystSnapshot>();
  const errors = new Map<string, AnalystTargetError>();
  const requests = new Map<string, Promise<void>>();

  async function fetchBoardAnalystTarget(ticker: string, force = false) {
    if (!ticker) return null;
    const cleanTicker = ticker.trim().toUpperCase();
    try {
      const data = await fetchYahooDeepStockData(cleanTicker, force);
      const targets = data?.analystTargets;
      const targetPrice = targets?.median || targets?.mean || targets?.high;
      if (typeof targetPrice === 'number' && Number.isFinite(targetPrice) && targetPrice > 0) {
        return {
          targetPrice,
          provider: 'Yahoo',
          source: 'Yahoo',
          targetMean: targets.mean,
          targetHigh: targets.high,
          targetLow: targets.low,
          numberOfAnalysts: targets.numberOfAnalysts || 0,
          consensus: targets.consensusRecommendation || null,
          valuation: data.valuation,
          calendar: data.calendar,
          profile: data.profile,
          cacheMetadata: data.cacheMetadata
        };
      }
    } catch (error: unknown) {
      dependencies.logDiagnostic(error);
    }
    throw new Error(`Analyst price target unavailable via proxy for ${cleanTicker}.`);
  }

  const render = (ticker: string, force = false): void => {
    const currentState = dependencies.getState();
    const publish = (
      text: string,
      title = '',
      className = 'hidden',
      presentation?: Omit<AnalystConsensusPresentation, 'text' | 'title' | 'className'>
    ) => dependencies.publish({ text, title, className, ...presentation });
    const hideConsensus = () => publish('');
    const analystTargetLabel = dependencies.translateText('Analyst target');
    if (!ticker || !currentState.positions[ticker]) {
      hideConsensus();
      return;
    }

    const timestamp = now();
    const snapshot = snapshots.get(ticker);
    const error = errors.get(ticker);
    const currentPrice = Number(currentState.positions[ticker].currentPrice);

    if (!force && snapshot && timestamp < snapshot.refreshAt) {
      const upside = calculateTargetUpsidePercent(snapshot.targetPrice, currentPrice);
      const analystCount = typeof snapshot.numberOfAnalysts === 'number' &&
        Number.isFinite(snapshot.numberOfAnalysts) && snapshot.numberOfAnalysts > 0
        ? snapshot.numberOfAnalysts
        : undefined;
      const targetLabel = `${analystTargetLabel} · ${snapshot.source}${snapshot.cacheMetadata?.freshness === 'stale' ? ' · ' + dependencies.translateText('Stale') : ''}`;
      if (upside !== undefined) {
        const upsideText = upside > 0
          ? `+${upside.toFixed(1)}% ${dependencies.translateText('upside to target')}`
          : upside < 0
            ? `${Math.abs(upside).toFixed(1)}% ${dependencies.translateText('below current price')}`
            : dependencies.translateText('At current price');
        const color = upside > 0
          ? 'border-emerald-800 bg-emerald-950/40 text-emerald-300'
          : upside < 0
            ? 'border-rose-800 bg-rose-950/40 text-rose-300'
            : 'border-slate-700 bg-slate-900 text-slate-300';
        publish(
          `${targetLabel} · ${formatUSD(snapshot.targetPrice)} · ${upsideText}`,
          `${snapshot.source} analyst target ${formatUSD(snapshot.targetPrice)}; ${upsideText} from current price ${formatUSD(currentPrice)}.${snapshot.cacheMetadata?.freshness === 'stale' ? ' ' + dependencies.translateText('Stale') : ''}`,
          `rounded border px-2.5 py-1 text-[10px] font-semibold ${color}`,
          {
            label: targetLabel,
            value: formatUSD(snapshot.targetPrice),
            upsideText,
            upsidePercent: upside,
            upsideTone: upside > 0 ? 'positive' : upside < 0 ? 'negative' : 'neutral',
            ...(analystCount !== undefined ? { analystCount } : {})
          }
        );
      } else {
        publish(
          `${targetLabel} · ${formatUSD(snapshot.targetPrice)} · ${dependencies.translateText('Current price unavailable')}`,
          `${snapshot.source} analyst target ${formatUSD(snapshot.targetPrice)}. Current price is unavailable for comparison.${snapshot.cacheMetadata?.freshness === 'stale' ? ' ' + dependencies.translateText('Stale') : ''}`,
          'rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10px] font-semibold text-slate-300',
          {
            label: targetLabel,
            value: formatUSD(snapshot.targetPrice),
            upsideText: dependencies.translateText('Current price unavailable'),
            upsideTone: 'neutral',
            ...(analystCount !== undefined ? { analystCount } : {})
          }
        );
      }
      return;
    }

    if (!force && error && timestamp - error.failedAt < retryMs) {
      publish('Analyst target unavailable', error.message, 'rounded border border-amber-800 bg-amber-950/30 px-2.5 py-1 text-[10px] font-semibold text-amber-300');
      return;
    }

    if (dependencies.isInitialQuoteRefreshPending() && !snapshot) {
      publish('Loading analyst target…', 'Waiting for the initial batch quote refresh.', 'rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10px] font-semibold text-slate-400');
      return;
    }

    if (requests.has(ticker)) return;

    publish('Checking analyst target…', '', 'rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10px] font-semibold text-slate-400');
    const request = fetchBoardAnalystTarget(ticker, force).then((result) => {
      if (!result) return;
      const receivedAt = now();
      const fetchedAt = result.cacheMetadata?.fetchedAt ?? receivedAt;
      const refreshAt = result.cacheMetadata?.freshness === 'stale'
        ? Math.min(receivedAt + staleRetryMs, result.cacheMetadata.staleUntil)
        : result.cacheMetadata?.freshUntil ?? fetchedAt + cacheTtlMs;
      snapshots.set(ticker, { ...result, fetchedAt, refreshAt });
      errors.delete(ticker);
    }).catch((requestError: unknown) => {
      const message = requestError instanceof Error ? requestError.message : String(requestError);
      errors.set(ticker, { failedAt: now(), message });
    }).finally(() => {
      requests.delete(ticker);
      if (isCurrentMarketInsightsTicker(dependencies.getState(), ticker)) render(ticker);
    });
    requests.set(ticker, request);
  };

  return { render };
}



export interface PortfolioEquitySyncControllerDependencies {
  subscribe: Parameters<typeof createPortfolioEquitySyncRuntime>[0]['subscribe'];
  getState(): PortfolioState;
  getAccountRole(): 'admin' | 'guest' | null;
  getAccountId(): string | null;
  captureSession(): SessionIdentityToken | null;
  isSessionCurrent(session: SessionIdentityToken): boolean;
  isInitialWorkspaceSyncSettled(): boolean;
  hasCashflowHistoryBaseline(accountId: string): boolean;
  setDerivedCache(
    updates: Pick<PortfolioState, 'portfolioEquity' | 'portfolioEquityUpdatedAt' | 'performanceValuations'>,
    persist: boolean
  ): boolean;
  pushCloudState(): Promise<boolean>;
}

/** Keeps durable/live-quote equity projection and deferred daily performance evidence session-bound. */
export function createPortfolioEquitySyncController(
  dependencies: PortfolioEquitySyncControllerDependencies
): ReturnType<typeof createPortfolioEquitySyncRuntime> {
  let performanceSnapshotInFlight = false;
  let performanceSnapshotPending = false;

  return createPortfolioEquitySyncRuntime({
    subscribe: dependencies.subscribe,
    getState: dependencies.getState,
    calculateEquity: (nextStoreState) => {
      const valuation = calculatePortfolioValuation({
        signedAccountBalance: nextStoreState.balance,
        freeCash: nextStoreState.cashCushion?.freeCash,
        marginPositions: Object.values(nextStoreState.positions || {}),
        cashHoldings: nextStoreState.cashCushion?.holdings || []
      });
      return valuation.accountBalanceAvailable && valuation.freeCashAvailable &&
        valuation.unpricedHoldings === 0 ? valuation.equity : Number.NaN;
    },
    setDerivedEquity: (equity, updatedAt, persist) => {
      dependencies.setDerivedCache({
        portfolioEquity: equity,
        portfolioEquityUpdatedAt: updatedAt
      }, persist);
    },
    onDurableEquityChanged: () => { void dependencies.pushCloudState(); },
    recordPerformanceSnapshot: async (_nextStoreState, timestamp) => {
      if (performanceSnapshotInFlight) {
        performanceSnapshotPending = true;
        return false;
      }
      const accountId = dependencies.getAccountId();
      const session = dependencies.captureSession();
      if (dependencies.getAccountRole() !== 'admin' || !accountId || !session) return false;

      performanceSnapshotInFlight = true;
      try {
        const {
          appendDailyPerformanceValuation,
          capturePortfolioPerformanceValuation
        } = await import('../domain/portfolioPerformanceCapture');

        // The cloud pull may have started while the lazy performance module was
        // resolving. Do not mutate protected valuation history until it settles.
        if (!dependencies.isInitialWorkspaceSyncSettled()) return false;

        let changed = false;
        do {
          performanceSnapshotPending = false;
          // A login switch may have happened while the lazy module was resolving.
          // Rebind to the active administrator only after that await; never save a
          // previous account's state into the newly authenticated account.
          const activeAccountId = dependencies.getAccountId();
          const activeSession = dependencies.captureSession();
          const isCurrentSession = dependencies.getAccountRole() === 'admin' &&
            Boolean(activeAccountId) &&
            activeSession !== null &&
            dependencies.isSessionCurrent(activeSession);
          if (!isCurrentSession || !activeAccountId) return changed;

          // Read after the lazy import resolves, not from the potentially stale
          // notification that initiated this asynchronous capture.
          const latestState = dependencies.getState();
          const cashflowHistoryComplete = dependencies.hasCashflowHistoryBaseline(activeAccountId);
          const observedAt = Math.max(timestamp, Date.now());
          const snapshot = capturePortfolioPerformanceValuation(
            latestState,
            observedAt,
            cashflowHistoryComplete
          );
          if (snapshot) {
            const existing = latestState.performanceValuations || [];
            const next = appendDailyPerformanceValuation(existing, snapshot);
            const unchanged = next.length === existing.length &&
              next.every((item, index) => item === existing[index]);
            if (!unchanged) {
              const saved = dependencies.setDerivedCache({ performanceValuations: next }, true);
              if (saved) changed = true;
            }
          }
        } while (performanceSnapshotPending);

        return changed;
      } finally {
        performanceSnapshotInFlight = false;
        performanceSnapshotPending = false;
      }
    },
    isPerformanceSnapshotReady: dependencies.isInitialWorkspaceSyncSettled
  });
}


export interface PostSaleFloorPresentationDependencies {
  getState(): PortfolioState;
  getRules(): BrokerAssumptions;
  getDailyRate(): number;
  getLanguage(): 'en' | 'ru';
  translateText(message: string): string;
  publishText(message: string): void;
}

/** Builds the existing post-sale balance-floor presentation from canonical portfolio state. */
export function createPostSaleFloorPresentationController(
  dependencies: PostSaleFloorPresentationDependencies
): { update(): void } {
  return {
    update: () => {
      const currentState = dependencies.getState();
      const setText = (status: string) => dependencies.publishText('Post-sale floor: ' + status);

      const tickers = Object.keys(currentState.positions);
      if (tickers.length === 0 || !tickers.some((ticker) => Number(currentState.positions[ticker]?.shares) > 0)) {
        setText(dependencies.translateText('No active trades'));
        return;
      }

      const netSaleProceeds = getPortfolioNetSaleProceeds(
        currentState,
        dependencies.getRules(),
        getPortfolioProjectionTickers(currentState)
      );
      const result = netSaleProceeds === null
        ? { status: 'unavailable' as const }
        : calculatePostSaleBalanceFloorHorizon({
          signedBalance: isValidSignedAccountBalance(currentState.balance)
            ? Number(currentState.balance)
            : Number.NaN,
          freeCash: (() => {
            const rawFreeCash = currentState.cashCushion?.freeCash === undefined
              ? currentState.cashBalance
              : currentState.cashCushion.freeCash;
            return isValidFreeCashInput(rawFreeCash) ? Number(rawFreeCash ?? 0) : Number.NaN;
          })(),
          netSaleProceeds,
          minimumRemainingBalanceUsd: currentState.portfolioSettings?.breakevenMinimumRemainingBalanceUsd ??
            DEFAULT_PORTFOLIO_SETTINGS.breakevenMinimumRemainingBalanceUsd
        }, dependencies.getDailyRate(), MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS);

      if (result.status === 'unavailable') {
        setText(dependencies.translateText('Post-sale balance estimate unavailable'));
        return;
      }

      if (result.status === 'already-below') {
        setText(
          dependencies.translateText('Already below floor') + ' (' + formatUSD(result.currentBalanceUsd) + ')'
        );
        return;
      }

      if (result.status === 'not-reached') {
        setText(dependencies.translateText('No projected floor breach within 10 years'));
        return;
      }

      const floorDate = new Date();
      floorDate.setDate(floorDate.getDate() + result.days);
      const floorDateStr = floorDate.toLocaleDateString(
        dependencies.getLanguage() === 'ru' ? 'ru-RU' : 'en-US',
        { month: 'short', day: 'numeric', year: 'numeric' }
      );
      setText(result.days + ' ' + dependencies.translateText('days') + ' (' + floorDateStr + ')');
    }
  };
}


export interface TrackedQuoteRecorderDependencies {
  getState(): PortfolioState;
  updateLiveQuote(ticker: string, update: {
    price: number;
    quoteSource: string;
    quoteUpdatedAt?: number;
    quoteDetails?: QuoteDetails;
    requestStartedAt?: number;
  }): boolean;
}

/** Accept only tracked symbols and preserve quote provenance on the canonical store path. */
export function createTrackedQuoteRecorder(
  dependencies: TrackedQuoteRecorderDependencies
): (
  ticker: string,
  price: number,
  sourceName: string,
  updatedAt?: number | null,
  quoteDetails?: QuoteDetails | null,
  requestStartedAt?: number
) => boolean {
  return (ticker, price, sourceName, updatedAt = null, quoteDetails = null, requestStartedAt) => {
    const symbol = ticker.trim().toUpperCase();
    const current = dependencies.getState();
    const matched = Boolean(
      current.positions[symbol] ||
      current.cashCushion?.holdings?.some((holding) => holding.ticker.trim().toUpperCase() === symbol) ||
      current.cashStocks?.some((holding) => holding.ticker.trim().toUpperCase() === symbol) ||
      current.guestPortfolioSnapshot?.tranches?.some((tranche) => tranche.ticker.trim().toUpperCase() === symbol)
    );
    if (!matched) return false;

    return dependencies.updateLiveQuote(symbol, {
      price,
      quoteSource: sourceName,
      ...(updatedAt === null || updatedAt === undefined ? {} : { quoteUpdatedAt: updatedAt }),
      ...(quoteDetails ? { quoteDetails } : {}),
      ...(requestStartedAt === undefined ? {} : { requestStartedAt })
    });
  };
}
