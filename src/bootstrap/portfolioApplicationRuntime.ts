import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { nextLiveQuoteRequestSequence } from '../services/quoteProvider';
import { createAuthSessionController, createAuthSessionStateStore } from '../application/authSessionController';
import { createSyncController, createPortfolioSyncController, createPortfolioBackupController, createCloudSyncController } from '../application/syncController';
import { createMarketDataController, createMarketDataStatusStore, createTradeNetStreamController, createLivePortfolioMarketDataRuntime, createBrokerNetAssetsHistoryController, getRequiredBrokerNetAssetsHistoryStartDate, createOvernightRolloverController, createAnalystConsensusController } from '../application/marketDataController';
import { createBrokerDataEventController } from '../application/brokerDataController';
import { createNavigationController, createPortfolioViewSelectionController } from '../application/navigationController';
import type { ApplicationRuntime } from '../application/applicationRuntime';
import { emitUiEvent } from '../ui/uiEventBus';
import { getAppLanguage, translateText } from '../services/i18n';
import { addBrokerEventListener, emitBrokerEvent } from '../services/brokerEventBus';
import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
import { setBreakevenText, setCloudStatusState, setCloudSyncStatus, getCloudSyncStatus, setAnalystConsensus } from '../ui/uiStateStore';
import { shouldApplyCloudSyncStatusOutcome } from '../ui/cloudSyncStatus';
import {
  calculatePostSaleBalanceFloorHorizon,
  resolveCommissionConfig,
  MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS,
} from '../domain/portfolio';
import { launchBackgroundTask } from '../services/launchBackgroundTask';
import { createPortfolioBrokerRefreshRuntime } from '../services/portfolioBrokerRefreshRuntime';
import { createPortfolioStartupLifecycleRuntime } from '../services/portfolioStartupLifecycleRuntime';
import { resetPortfolioRuntime } from '../services/portfolioResetRuntime';
import { repairCurrentBrowserAppCache } from '../services/browserProfileRepairRuntime';
import { createPortfolioEquitySyncRuntime } from '../services/portfolioEquitySyncRuntime';
import { getLatestCompletedBrokerReportDate } from '../domain/brokerNetAssetsHistory';
import { createTradesHistorySyncRuntime, type TradesHistorySyncMode, type TradesHistorySyncSource } from '../application/history/tradesHistorySyncRuntime';
import { createAdminClosedHistorySyncOperation } from '../application/history/adminClosedHistorySyncOperation';
import { createPortfolioStartupRuntime, type PortfolioStartupPreparation } from '../services/portfolioStartupRuntime';
import { createPortfolioAuthenticatedStartupRuntime } from '../services/portfolioAuthenticatedStartupRuntime';
import { preloadDeskChunks } from '../services/deskChunkPreloader';
import { createPortfolioDataLoadingRuntime } from '../application/portfolioDataLoadingRuntime';
import { createPortfolioSessionRuntime } from '../services/portfolioSessionRuntime';
import { createPortfolioAuthenticationRuntime } from '../services/portfolioAuthenticationRuntime';
import { createAdminGuestPreviewRuntime } from '../services/adminGuestPreviewRuntime';
import {
  DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
  DEFAULT_GUEST_REFRESH_INTERVAL_MS,
  normalizeQuoteRefreshInterval
} from '../services/portfolioAutoRefresh';
import { getMarketInsightsTicker, getPortfolioNetSaleProceeds, getPortfolioProjectionTickers } from '../domain/portfolioSelectors';
import { DEFAULT_PORTFOLIO_SETTINGS, normalizePortfolioSettings } from '../domain/portfolioSettings';
import {
  getPositiveMarketPrice,
  isValidFreeCashInput,
  isValidSignedAccountBalance
} from '../domain/portfolioValuation';
import {
  createFreedomQuoteStreamTicket,
  buildFreedomQuoteStreamSocketUrl,
  createFreedomAccountStreamTicket,
  buildFreedomAccountStreamSocketUrl,
  clearCloudHistory,
  clearFreedomCashflowCache,
  pullCloudHistory,
  pushCloudHistory,
  setSecretGetter,
  prepareSessionStartupBundle,
  validateGatewaySecret,
  getUserForGatewaySecret,
  getAuthStatus,
  getCurrentUser,
  listUsers,
  logoutAccount,
  startAdminGuestPreviewSession,
  endAdminGuestPreviewSession,
  fetchFreedomTradeNetBrokerReport,
  fetchFreedomTradeNetBrokerNetAssetsHistory,
  getGuestPortfolioSnapshot,
  publishGuestPortfolioSnapshots as publishGuestPortfolioSnapshotsBatch,
  cancelPendingApiReads,
  clearCloudEncryptionSecretCache,
  getStartupBundleContext
} from '../services/api';
import {
  activatePortfolioStorageScope,
  areHeaderCredentialsConfigured,
  clearBrokerRules,
  getGatewaySecret,
  getQuoteRefreshInterval,
  loadBrokerRules,
  restoreGatewaySecret,
  persistGatewaySecret,
  loadSavedState,
  loadSavedHistory,
  initializeSavedHistoryStorage,
  hasFreedomCashflowHistoryBaseline,
  markFreedomCashflowHistoryBaseline,
  getFreedomCashflowTradeCheckpoint,
  markFreedomCashflowTradeCheckpoint,
  savePortfolioSnapshot,
  savePortfolioStateSnapshot,
  saveSavedHistory,
  saveApiKeys,
  saveGatewaySecret,
  setGatewaySecret,
  saveQuoteRefreshInterval,
  getPortfolioPerformancePeriodPreference,
  saveState,
} from '../services/storage';
import {
  logAppMessage,
  showToast
} from '../ui/notifications';
import {
  renderBoard as renderBoardUI,
} from '../ui/renderBoard';
import { getTotalPortfolioInvested } from '../domain/portfolioSelectors';
import { DEFAULT_BROKER_ASSUMPTIONS, normalizeBrokerAssumptions } from '../domain/brokerAssumptions';
import { calculatePortfolioValuation } from '../domain/portfolioValuation';
import { formatUSD } from '../utils/formatters';
import { migrateLegacyCloudHoldingsToPositions, portfolioStore } from '../store/portfolioStore';
import { createBlankPortfolioState } from '../store/portfolioDefaults';
import { normalizeSavedFreedomCashflows, parseFreedomCashflowDate } from '../domain/freedomCashflows';
import { createFreedomMarginFeeAllocationInputKey } from '../domain/freedomMarginFees';
import { createGuestPortfolioHydrationRuntime } from '../services/guestPortfolioHydrationRuntime';
import { createGuestPortfolioAssignmentRuntime } from '../services/guestPortfolioAssignmentRuntime';
import { createSessionIdentityGuard } from '../utils/sessionIdentityGuard';
import type { BrokerAssumptions, PortfolioState, QuoteDetails } from '../types/portfolio';
import { addToast, type ToastVariant } from '../ui/notificationStore';
import { privacySafeOperationalMetrics } from '../services/privacySafeOperationalMetrics';

// ==========================================
const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

// USER-CONFIGURABLE BROKER DEFAULT ASSUMPTIONS
// ==========================================
const DEFAULT_TRADERNET_RULES: BrokerAssumptions = DEFAULT_BROKER_ASSUMPTIONS;
const TRADERNET_RULES: BrokerAssumptions = { ...DEFAULT_TRADERNET_RULES };


/** Create an empty guest workspace while retaining device/account settings. */
function createCleanWorkspaceState(now = Date.now()): PortfolioState {
  const current = portfolioStore.getState();
  return {
    ...createBlankPortfolioState(now),
    brokerAssumptions: current.brokerAssumptions,
    apiKeys: current.apiKeys,
    gatewaySecret: current.gatewaySecret,
    autoRefreshInterval: current.autoRefreshInterval
  };
}

// Guest sessions may read the shared snapshot, but must never enqueue cloud writes.
let canWriteCloudState = false;
let currentAccountRole: 'admin' | 'guest' | null = null;
let currentAccountId: string | null = null;
const currentAccountSessionGuard = createSessionIdentityGuard(null);
const guestPortfolioAssignmentRuntime = createGuestPortfolioAssignmentRuntime({
  getAccountRole: () => currentAccountRole,
  requireAdmin: (action) => requireAdmin(action),
  getState: () => portfolioStore.getState(),
  setState: (updates) => {
    portfolioStore.setState(updates);
      },
  persistState: (nextState) => saveState(nextState),
  pushState: () => pushStateToCloud(),
  listUsers,
  publishBatch: publishGuestPortfolioSnapshotsBatch,
  renderBoard,
  showToast,
  logError: (_message, error) => logSafeDiagnostic('error', 'broker-data', error),
  logAppMessage
});
guestPortfolioAssignmentRuntime.bind();
let lastRenderedDeskView: string | null = null;
let initialQuoteRefreshPending = false;
function showToastWithStringVariant(message: string, variant?: string): void {
  const typedVariant: ToastVariant | undefined =
    variant === 'info' || variant === 'success' || variant === 'warning' || variant === 'error'
      ? variant
      : undefined;
  showToast(message, typedVariant);
}


// Broker requests are coordinated through a typed adapter shared by manual sync
// and scheduled account refreshes. Broker response handlers remain app-owned.
const portfolioBrokerRefreshRuntime = createPortfolioBrokerRefreshRuntime();

// Automatic quote and supplemental-data cadence is centralized in the
// role-aware portfolio auto-refresh scheduler.

// Cached broker limit prices must win over default targets during asynchronous refreshes.
let activeLimitSellTargets: Record<string, number> = {};

// ==========================================
// CLOUDFLARE WORKERS KV REPLICATION ENGINE
// ==========================================
function setCloudStatus(status: string, text: string) {
  setCloudStatusState({ status, text });
}

// Broker snapshot, execution, order and tranche events are owned by the broker controller.

const guestPortfolioHydrationRuntime = createGuestPortfolioHydrationRuntime({
  getSessionIdentity: (missingGeneration) => {
    const identity = currentAccountSessionGuard.capture();
    return {
      role: currentAccountRole,
      accountId: currentAccountId,
      secret: getGatewaySecret(),
      generation: identity?.generation ?? missingGeneration
    };
  },
  getGuestPortfolioSnapshot,
  getActiveView: () => portfolioStore.getState().activeView,
  getCurrentCashHoldings: () => portfolioStore.getState().cashCushion?.holdings || [],
  createCleanWorkspaceState,
  importGuestWorkspace: (guestWorkspace) => {
    portfolioStore.importState(guestWorkspace);
        saveState(portfolioStore.getState());
    renderBoard();
  }
});

/** Hydrate a guest from their server-scoped projection, never from the shared portfolio. */

const brokerDataEventController = createBrokerDataEventController({
  store: portfolioStore,
  getAccountRole: () => currentAccountRole,
  getBrokerAssumptions: () => TRADERNET_RULES,
  requireAdmin: (action) => requireAdmin(action),
  loadSavedBrokerExecutions: () =>
    freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data,
  guestAssignments: guestPortfolioAssignmentRuntime,
  pushCloudState: () => pushStateToCloud(),
  saveState: (state, afterSave) => saveState(state, afterSave),
  renderBoard: () => renderBoard(),
  showToast: (message, tone) => showToast(message, tone),
  translateText: (message) => translateText(message, getAppLanguage()),
  logAppMessage,
  logDiagnostic: (level, area, details) => logSafeDiagnostic(level, area, details)
});
brokerDataEventController.bind();

async function refreshGuestPortfolioSnapshot(): Promise<boolean> {
  try {
    const refreshed = await guestPortfolioHydrationRuntime.pullGuestPortfolioSnapshot();
    if (!refreshed) return false;
    // Guest hydration is a read-only, server-scoped projection refresh, not a
    // KV workspace write. Keep it out of the global write-progress animation;
    // explicit Manual Sync owns the aggregate progress state.
    if (getCloudSyncStatus().status !== 'syncing') {
      setCloudStatus('online', 'CONNECTED');
    }
    return true;
  } catch (error) {
    if (getCloudSyncStatus().status !== 'syncing') {
      setCloudStatus('error', 'UNAVAILABLE');
    }
    throw error;
  }
}

async function pullGuestPortfolioSnapshot(): Promise<boolean> {
  return refreshGuestPortfolioSnapshot();
}

let initialWorkspaceSyncSettled = false;
let performanceSnapshotInFlight = false;
let performanceSnapshotPending = false;

const portfolioEquitySyncRuntime = createPortfolioEquitySyncRuntime({
  subscribe: (listener) => portfolioStore.subscribe((nextStoreState, source) => listener(nextStoreState, source)),
  getState: () => portfolioStore.getState(),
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
    portfolioStore.setDerivedCacheState({
      portfolioEquity: equity,
      portfolioEquityUpdatedAt: updatedAt
    }, persist);
  },
  onDurableEquityChanged: () => { void pushStateToCloud(); },
  recordPerformanceSnapshot: async (_nextStoreState, timestamp) => {
    // Performance history is administrator-owned until PT-05 tenant isolation is implemented.
    if (performanceSnapshotInFlight) {
      performanceSnapshotPending = true;
      return false;
    }
    const accountId = currentAccountId;
    const session = currentAccountSessionGuard.capture();
    if (currentAccountRole !== 'admin' || !accountId || !session) return false;

    performanceSnapshotInFlight = true;
    try {
      const {
        appendDailyPerformanceValuation,
        capturePortfolioPerformanceValuation
      } = await import('../domain/portfolioPerformanceCapture');

      // The cloud pull may have started while the lazy performance module was
      // resolving. Do not mutate protected valuation history until it settles.
      if (!initialWorkspaceSyncSettled) return false;

      let changed = false;
      do {
        performanceSnapshotPending = false;
        // A login switch may have happened while the lazy module was resolving.
        // Rebind to the active administrator only after that await; never save a
        // previous account's state into the newly authenticated account.
        const activeAccountId = currentAccountId;
        const activeSession = currentAccountSessionGuard.capture();
        const isCurrentSession = currentAccountRole === 'admin' &&
          Boolean(activeAccountId) &&
          activeSession !== null &&
          currentAccountSessionGuard.isCurrent(activeSession);
        if (!isCurrentSession || !activeAccountId) return changed;

        // Read after the lazy import resolves, not from the potentially stale
        // notification that initiated this asynchronous capture.
        const latestState = portfolioStore.getState();
        const cashflowHistoryComplete = hasFreedomCashflowHistoryBaseline(activeAccountId);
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
            const saved = portfolioStore.setDerivedCacheState({ performanceValuations: next }, true);
            if (saved) {
              changed = true;
            }
          }
        }
      } while (performanceSnapshotPending);

      return changed;
    } finally {
      performanceSnapshotInFlight = false;
      performanceSnapshotPending = false;
    }
  },
  isPerformanceSnapshotReady: () => initialWorkspaceSyncSettled
});


const marketDataStatusStore = createMarketDataStatusStore();

const brokerNetAssetsHistoryController = createBrokerNetAssetsHistoryController({
  isAdmin: () => currentAccountRole === 'admin',
  getScope: () => {
    const session = currentAccountSessionGuard.capture();
    if (currentAccountRole !== 'admin' || !currentAccountId || !session) return null;
    return `${currentAccountId}:${session.identity}:${session.generation}`;
  },
  isScopeCurrent: (scope) => {
    const session = currentAccountSessionGuard.capture();
    return currentAccountRole === 'admin' && Boolean(currentAccountId) && Boolean(session) &&
      `${currentAccountId}:${session?.identity}:${session?.generation}` === scope &&
      Boolean(session && currentAccountSessionGuard.isCurrent(session));
  },
  getRequiredStartDate: (preference) =>
    getRequiredBrokerNetAssetsHistoryStartDate(portfolioStore.getState(), preference),
  getStoredReportDates: () => (portfolioStore.getState().brokerNetAssetsHistory || [])
    .map((observation) => observation.reportDate),
  getRange: () => ({
    startDate: getRequiredBrokerNetAssetsHistoryStartDate(portfolioStore.getState()) ||
      new Date().toISOString().slice(0, 10),
    endDate: getLatestCompletedBrokerReportDate(Date.now())
  }),
  getHistory: () => portfolioStore.getState().brokerNetAssetsHistory || [],
  fetchReport: fetchFreedomTradeNetBrokerReport,
  fetchStoredHistory: fetchFreedomTradeNetBrokerNetAssetsHistory,
  saveHistory: (history, scope) => {
    const session = currentAccountSessionGuard.capture();
    if (currentAccountRole !== 'admin' || !currentAccountId || !session ||
        !currentAccountSessionGuard.isCurrent(session) ||
        `${currentAccountId}:${session.identity}:${session.generation}` !== scope) return false;
    return portfolioStore.setDerivedCacheState({ brokerNetAssetsHistory: history }, true);
  },
  onStatus: (status) => marketDataStatusStore.setStatus(status),
  scheduleNextBatch: (callback, delayMs) => {
    const timer = window.setTimeout(callback, delayMs);
    return () => window.clearTimeout(timer);
  }
});


function settleInitialWorkspaceSync(): void {
  initialWorkspaceSyncSettled = true;
  portfolioEquitySyncRuntime.flushDeferredPerformanceSnapshot();
  void brokerNetAssetsHistoryController.sync();
}


const cloudSyncController = createCloudSyncController({
  getAccountRole: () => currentAccountRole,
  canWriteCloudState: () => canWriteCloudState,
  areHeaderCredentialsConfigured,
  pullGuestPortfolioSnapshot,
  captureSession: () => currentAccountSessionGuard.capture(),
  isSessionCurrent: (session) => currentAccountSessionGuard.isCurrent(session),
  store: {
    getState: () => portfolioStore.getState(),
    replaceFromConfirmedCloudPull: (state) => portfolioStore.replaceFromConfirmedCloudPull(state),
    replaceFromAuthoritativeCloudSnapshotWithRecovery: (state, isCurrentSession) =>
      portfolioStore.replaceFromAuthoritativeCloudSnapshotWithRecovery(state, isCurrentSession),
    importState: (state) => portfolioStore.importState(state)
  },
  createBlankPortfolioState,
  migrateLegacyCloudHoldingsToPositions,
  loadSavedState,
  setCloudStatus,
  getCloudSyncStatus,
  setCloudSyncStatus,
  shouldApplyCloudSyncStatusOutcome,
  showToast: showToastWithStringVariant,
  logAppMessage,
  logDiagnostic: (level, error) => logSafeDiagnostic(level, 'cloud-sync', error),
  translateText: (message) => translateText(message, getAppLanguage()),
  setActiveView,
  scrollWorkspace: () => document.getElementById('mainTerminalView')?.scrollIntoView({ behavior: 'auto', block: 'start' }),
  recordMetric: (name, outcome, duration) =>
    privacySafeOperationalMetrics.record(name, outcome, duration)
});

async function pushStateToCloud(forceImmediate = false, announceProgress = false): Promise<boolean> {
  return cloudSyncController.pushStateToCloud(forceImmediate, announceProgress);
}

// Keep the canonical store snapshot and its live getter at this boundary; the
// controller supplies both to syncCloudStateService for every accepted operation.
async function syncCloudState(
  mode = 'push',
  pullOptions: {
    protectLocalEditsDuringPull?: boolean;
    replaceLocalState?: boolean;
    announceProgress?: boolean;
    cloudAuthoritative?: boolean;
    skipUnchangedSnapshotOnStartup?: boolean;
    onSnapshotApplied?: () => void;
  } = {}
): Promise<boolean> {
  // state: portfolioStore.getState(),
  // getState: () => portfolioStore.getState(),
  // if (pullOptions.announceProgress !== true) return;
  return cloudSyncController.syncCloudState(mode, pullOptions);
}

async function pullCloudAndRewriteLocal(
  parsedState: Record<string, unknown>,
  replaceLocalState = false,
  cloudAuthoritative = false,
  isCurrentSession: () => boolean = () => true
): Promise<void> {
  return cloudSyncController.pullCloudAndRewriteLocal(
    parsedState,
    replaceLocalState,
    cloudAuthoritative,
    isCurrentSession
  );
}

function flushDeferredStartupCloudWrite(): void {
  cloudSyncController.releaseStartupCloudWrites();
}

function releaseStartupCloudWrites(): void {
  cloudSyncController.releaseStartupCloudWrites();
}

async function resetToBlankState(): Promise<void> {
  const resetSession = currentAccountSessionGuard.capture();
  const resetSecret = getGatewaySecret();
  const isResetSessionCurrent = () =>
    currentAccountRole === 'admin' &&
    resetSession !== null &&
    currentAccountSessionGuard.isCurrent(resetSession) &&
    getGatewaySecret() === resetSecret;
  if (!isResetSessionCurrent()) return;

  await resetPortfolioRuntime({
    isSessionCurrent: isResetSessionCurrent,
    confirmReset: () => confirm(translateText("Reset the terminal to a blank slate? This clears saved portfolio and history data locally and in KV cloud. It does not delete TradeNet records held by the broker; those read-only records may reappear when broker history is refreshed.")),
    getPreviousState: () => portfolioStore.getState(),
    resetStore: (now) => { portfolioStore.resetToBlankState(now, false); return portfolioStore.getState(); },
    saveLocalSnapshot: (resetState) => savePortfolioSnapshot(resetState, { brokerExecutedTrades: [], cashflows: [] }, { deviceActiveView: 'COMBINED' }),
    getPreviousDeviceActiveView: () => { try { return localStorage.getItem('portfolio_active_view'); } catch { return null; } },
    restoreDeviceActiveView: (previousView) => { try { if (previousView === null) localStorage.removeItem('portfolio_active_view'); else localStorage.setItem('portfolio_active_view', previousView); } catch (error) { logSafeDiagnostic('error', 'browser-storage', error); } },
    restorePreviousState: (previousState) => { portfolioStore.restoreInMemorySnapshot(previousState); },
    queueCloudSnapshotPush: () => pushStateToCloud(true, true),
    clearCloudHistory: () => clearCloudHistory(resetSecret, { isCurrentSession: isResetSessionCurrent }),
    renderBoard,
    showToast,
    logDiagnostic: (level, category, error) => logSafeDiagnostic(level, category, error),
    logMessage: logAppMessage
  });
}

function getDailyRate() {
  return TRADERNET_RULES.annualBorrowRate / TRADERNET_RULES.dayCountBasis;
}

function loadTradernetRules() {
  const savedRules = loadBrokerRules();
  const normalized = normalizeBrokerAssumptions(savedRules, portfolioStore.getState().brokerAssumptions);
  Object.assign(TRADERNET_RULES, normalized);
  if (savedRules !== null) portfolioStore.updateAssumptions(normalized);
}

function saveBrokerRuleInputs(values: import('../components/SettingsDesk').BrokerRulesFormValues) {
  const [rolloverHour, rolloverMinute] = values.rolloverTime.split(':').map(Number);
  const previousRollover = `${TRADERNET_RULES.rolloverHour}:${TRADERNET_RULES.rolloverMinute}`;
  const requestedMaintenance = Number(values.maintenanceMargin) / 100;
  const requestedStopOut = Number(values.stopOutRatio) / 100;
  if (requestedStopOut > requestedMaintenance) {
    showToast('Stop-out equity must not exceed maintenance equity.', 'error');
    return;
  }
  const updatedRules = normalizeBrokerAssumptions({
    ...TRADERNET_RULES,
    annualBorrowRate: Number(values.annualRate) / 100,
    dayCountBasis: Number(values.dayCountBasis),
    maintenanceEquityRatio: requestedMaintenance,
    stopOutRatio: requestedStopOut,
    rolloverHour,
    rolloverMinute,
    commissionPerShare: Number(values.commPerShare),
    commissionRatePct: Number(values.commVolumePct) / 100,
    commissionMin: Number(values.minCommOrder)
  }, TRADERNET_RULES);
  if (!portfolioStore.updateAssumptions(updatedRules)) return;
  Object.assign(TRADERNET_RULES, updatedRules);
  const nextRollover = `${TRADERNET_RULES.rolloverHour}:${TRADERNET_RULES.rolloverMinute}`;
  if (previousRollover !== nextRollover) {
    if (!portfolioStore.setLastRolloverTimestamp(getLatestRolloverTimestamp(new Date(), TRADERNET_RULES.rolloverHour, TRADERNET_RULES.rolloverMinute, TRADERNET_RULES.rolloverTimeZone))) return;
    saveState(portfolioStore.getState(), pushStateToCloud);
  }
  verifyTradernetRulesOnload();
  renderBoard();
}
function resetBrokerRules() {
  const previousRollover = `${TRADERNET_RULES.rolloverHour}:${TRADERNET_RULES.rolloverMinute}`;
  if (!portfolioStore.updateAssumptions(DEFAULT_TRADERNET_RULES)) return;
  Object.assign(TRADERNET_RULES, DEFAULT_TRADERNET_RULES);
  clearBrokerRules();
  if (previousRollover !== `${TRADERNET_RULES.rolloverHour}:${TRADERNET_RULES.rolloverMinute}`) {
    if (!portfolioStore.setLastRolloverTimestamp(getLatestRolloverTimestamp(new Date(), TRADERNET_RULES.rolloverHour, TRADERNET_RULES.rolloverMinute, TRADERNET_RULES.rolloverTimeZone))) return;
    saveState(portfolioStore.getState(), pushStateToCloud);
  }
  verifyTradernetRulesOnload();
  renderBoard();
}

function verifyTradernetRulesOnload() {
  // Do not serialize account-specific margin assumptions or rollover settings to the console.
  logSafeDiagnostic('info', 'broker-data');
}


const overnightRolloverController = createOvernightRolloverController({
  getState: () => portfolioStore.getState(),
  getRules: () => TRADERNET_RULES,
  getDailyRate,
  getTotalPortfolioInvested,
  setLastRolloverTimestamp: (timestamp) => portfolioStore.setLastRolloverTimestamp(timestamp),
  applyRollover: (debt, interest, timestamp, recordAsRealized) =>
    portfolioStore.applyRollover(debt, interest, timestamp, recordAsRealized),
  saveState: (queueCloudPush) => { saveState(portfolioStore.getState(), queueCloudPush); },
  queueCloudPush: () => pushStateToCloud(),
  notifyInterestAccrued: (message) => addToast(message, 'info')
});

function applyOvernightRollover(): boolean {
  return overnightRolloverController.apply();
}


const portfolioViewSelectionController = createPortfolioViewSelectionController({
  setView: (view) => portfolioStore.setActiveView(view),
  renderBoard
});

function setActiveView(view: string): void {
  portfolioViewSelectionController.setActiveView(view);
}

const switchView = setActiveView;

function updateCombinedBreakeven() {
  const currentState = portfolioStore.getState();
  const setText = (status: string) => setBreakevenText('Post-sale floor: ' + status);

  const tickers = Object.keys(currentState.positions);
  if (tickers.length === 0 || !tickers.some((ticker) => Number(currentState.positions[ticker]?.shares) > 0)) {
    setText(translateText('No active trades', getAppLanguage()));
    return;
  }

  const netSaleProceeds = getPortfolioNetSaleProceeds(currentState, TRADERNET_RULES, getPortfolioProjectionTickers(currentState));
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
    }, getDailyRate(), MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS);

  if (result.status === 'unavailable') {
    setText(translateText('Post-sale balance estimate unavailable', getAppLanguage()));
    return;
  }

  if (result.status === 'already-below') {
    setText(
      translateText('Already below floor', getAppLanguage()) + ' (' + formatUSD(result.currentBalanceUsd) + ')'
    );
    return;
  }

  if (result.status === 'not-reached') {
    setText(translateText('No projected floor breach within 10 years', getAppLanguage()));
    return;
  }

  const floorDate = new Date();
  floorDate.setDate(floorDate.getDate() + result.days);
  const floorDateStr = floorDate.toLocaleDateString(
    getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US',
    { month: 'short', day: 'numeric', year: 'numeric' }
  );
  setText(result.days + ' ' + translateText('days', getAppLanguage()) + ' (' + floorDateStr + ')');
}
function renderBoard() {
  renderBoardUI(portfolioStore.getState(), {
    rules: TRADERNET_RULES,
    onRenderAnalystConsensus: renderBoardAnalystConsensus,
    onUpdateCombinedBreakeven: updateCombinedBreakeven,
    lastDeskView: lastRenderedDeskView,
    onUpdateLastDeskView: (view: string) => { lastRenderedDeskView = view; }
  });

}


const analystConsensusController = createAnalystConsensusController({
  getState: () => portfolioStore.getState(),
  isInitialQuoteRefreshPending: () => initialQuoteRefreshPending,
  publish: setAnalystConsensus,
  translateText: (message) => translateText(message, getAppLanguage()),
  logDiagnostic: (error) => logSafeDiagnostic('warn', 'market-data', error)
});

function renderBoardAnalystConsensus(ticker: string, force = false): void {
  analystConsensusController.render(ticker, force);
}

function recordTrackedPrice(
  ticker: string,
  price: number,
  sourceName: string,
  updatedAt: number | null = null,
  quoteDetails: QuoteDetails | null = null,
  requestStartedAt?: number
) {
  const symbol = ticker.trim().toUpperCase();
  const current = portfolioStore.getState();
  const matched = Boolean(
    current.positions[symbol] ||
    current.cashCushion?.holdings?.some((holding) => holding.ticker.trim().toUpperCase() === symbol) ||
    current.cashStocks?.some((holding) => holding.ticker.trim().toUpperCase() === symbol) ||
    current.guestPortfolioSnapshot?.tranches?.some((tranche) => tranche.ticker.trim().toUpperCase() === symbol)
  );
  if (!matched) return false;

  return portfolioStore.updateLiveQuote(symbol, {
    price,
    quoteSource: sourceName,
    ...(updatedAt === null ? {} : { quoteUpdatedAt: updatedAt }),
    ...(quoteDetails ? { quoteDetails } : {}),
    ...(requestStartedAt === undefined ? {} : { requestStartedAt })
  });
}


const tradeNetStreamController = createTradeNetStreamController({
  getCurrentSessionKey: () => currentAccountRole && currentAccountId
    ? `${currentAccountRole}:${currentAccountId}`
    : '',
  isAdmin: () => currentAccountRole === 'admin',
  createAccountTicket: async () => {
    const result = await createFreedomAccountStreamTicket();
    return { ticket: result.ticket };
  },
  buildAccountSocketUrl: buildFreedomAccountStreamSocketUrl,
  loadSavedBrokerExecutions: () =>
    freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data,
  getCurrentBrokerExecutions: () => portfolioStore.getState().brokerExecutedTrades || [],
  createQuoteTicket: async (tickers) => {
    const result = await createFreedomQuoteStreamTicket(tickers);
    return { ticket: result.ticket };
  },
  buildQuoteSocketUrl: buildFreedomQuoteStreamSocketUrl,
  nextRequestSequence: nextLiveQuoteRequestSequence,
  recordQuote: (ticker, price, source, updatedAt, details, requestStartedAt) =>
    recordTrackedPrice(ticker, price, source, updatedAt, details as QuoteDetails, requestStartedAt),
  renderAfterUpdate: () => renderBoard(),
  logAppMessage,
  logStreamWarning: (message) => logSafeDiagnostic('warn', 'broker-stream', message),
  showBlockedNotice: (message) => showToast(translateText(message, getAppLanguage()), 'error')
});

function stopFreedomAccountStreamRuntime(): void {
  tradeNetStreamController.stopAccountStream();
}

function stopFreedomQuoteStreamRuntime(): void {
  tradeNetStreamController.stopQuoteStream();
}

/**
 * Start the private account stream for the currently authenticated administrator.
 * Broker startup calls this before attempting the one-shot account/trade/order
 * reads, allowing the persistent stream to satisfy those initial snapshots.
 */
export function startFreedomAccountStreamForSession(sessionKey: string): Promise<boolean> {
  return tradeNetStreamController.startAccountStreamForSession(sessionKey);
}


const livePortfolioMarketDataRuntime = createLivePortfolioMarketDataRuntime({
  getPortfolioState: () => portfolioStore.getState(),
  getAccountRole: () => currentAccountRole,
  getAccountSessionKey: () => currentAccountRole && currentAccountId
    ? `${currentAccountRole}:${currentAccountId}`
    : null,
  isDocumentHidden: () => document.hidden,
  startAccountStreamForSession: (sessionKey) => startFreedomAccountStreamForSession(sessionKey),
  ensureAccountStreamStarted: (sessionKey) => tradeNetStreamController.ensureAccountStreamStarted(sessionKey),
  stopAccountStream: stopFreedomAccountStreamRuntime,
  startQuoteStream: (tickers, sessionKey) => tradeNetStreamController.startQuoteStream(tickers, sessionKey),
  stopQuoteStream: stopFreedomQuoteStreamRuntime,
  refreshAccountInfo: (force) => portfolioBrokerRefreshRuntime.refreshAccountInfo(force),
  refreshActiveOrders: () => portfolioBrokerRefreshRuntime.refreshActiveOrders(),
  refreshExecutedTrades: () => portfolioBrokerRefreshRuntime.refreshExecutedTrades('background'),
  pullGuestPortfolioSnapshot,
  recordTrackedPrice,
  saveCurrentState: () => { saveState(portfolioStore.getState()); },
  renderBoard,
  logDiagnostic: (level, area, error) => logSafeDiagnostic(level, area, error),
  logAppMessage
});

function refreshAllLivePrices(force = false): Promise<boolean> {
  return livePortfolioMarketDataRuntime.refreshAllLivePrices(force);
}

function refreshAllLivePricesAfterCurrent(force = false): Promise<boolean> {
  return livePortfolioMarketDataRuntime.refreshAllLivePricesAfterCurrent(force);
}

function refreshSupplementalPortfolioData(forceAccountRest = false): Promise<boolean> {
  return livePortfolioMarketDataRuntime.refreshSupplementalPortfolioData(forceAccountRest);
}

/**
 * Merge local/admin store history with the separately encrypted cloud history
 * before writing. A first sync on a new device must never replace a populated
 * cloud ledger with an empty local snapshot.
 */
const performAdminClosedHistorySync = createAdminClosedHistorySyncOperation({
  getAccountRole: () => currentAccountRole,
  getAccountId: () => currentAccountId,
  sessionGuard: currentAccountSessionGuard,
  brokerAdapter: freedomBrokerAdapter,
  pullCloudHistory,
  pushCloudHistory,
  clearFreedomCashflowCache,
  loadSavedHistory,
  saveSavedHistory,
  savePortfolioStateSnapshot,
  hasFreedomCashflowHistoryBaseline,
  markFreedomCashflowHistoryBaseline,
  getFreedomCashflowTradeCheckpoint,
  markFreedomCashflowTradeCheckpoint,
  store: portfolioStore,
  onEncryptionMigrationFailure: () => emitBrokerEvent('broker:closed-history-encryption-migration-failed'),
  logAppMessage,
  logSafeDiagnostic
});

function getAdminClosedHistorySyncCoalesceKey(): string {
  const current = portfolioStore.getState();
  const storedExecutions = freedomBrokerAdapter.normalizeExecutions(
    loadSavedHistory().brokerExecutedTrades,
    { source: 'cache' }
  ).data;
  const brokerExecutions = current.brokerExecutedTrades?.length
    ? current.brokerExecutedTrades
    : storedExecutions;
  return createFreedomMarginFeeAllocationInputKey(
    current.cashflows || [],
    brokerExecutions,
    current.closedTrades || [],
    {
      trancheTypes: current.activeTrancheTypes || {},
      trancheMixes: current.activeTrancheMixes || {},
      openAppPositions: brokerExecutions.length > 0 ? {} : current.positions || {}
    }
  );
}

const tradesHistorySyncRuntime = createTradesHistorySyncRuntime({
  getSessionKey: () => {
    if (currentAccountRole !== 'admin') return null;
    const session = currentAccountSessionGuard.capture();
    return session ? `${session.identity}:${session.generation}` : null;
  },
  perform: ({ mode, source, forceRefresh }) => performAdminClosedHistorySync(mode, source, forceRefresh)
});

/** All scheduled, manual and Trades-page history work joins this session-scoped owner. */
function syncAdminClosedHistory(source: TradesHistorySyncSource = 'scheduler', mode: TradesHistorySyncMode = 'refresh', forceRefresh = false): Promise<boolean> {
  return tradesHistorySyncRuntime.run({ mode, source, forceRefresh, coalesceKey: getAdminClosedHistorySyncCoalesceKey() });
}

addBrokerEventListener('broker:request-closed-history-sync-and-wait', (request) => {
  void syncAdminClosedHistory('trades-desk', request.mode, request.forceRefresh).then(
    request.resolve,
    () => request.resolve(false)
  );
});

const { pageDataLoadingCoordinator, portfolioAutoRefresh } = createPortfolioDataLoadingRuntime({
  getRole: () => currentAccountRole,
  getSessionKey: () => {
    const session = currentAccountSessionGuard.capture();
    return session ? session.identity + ':' + session.generation : null;
  },
  getActiveView: () => portfolioStore.getState().activeView,
  isVisible: () => !document.hidden,
  isWorkspaceReady: () => initialWorkspaceSyncSettled,
  getQuoteRefreshInterval: () => getQuoteRefreshInterval(
    currentAccountRole === 'guest' ? DEFAULT_GUEST_REFRESH_INTERVAL_MS : DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
    currentAccountRole === 'guest' ? 'guest' : 'admin'
  ),
  loaders: {
    quotes: (trigger) => refreshAllLivePrices(trigger === 'startup' || trigger === 'refresh'),
    'broker-account': (trigger) => refreshSupplementalPortfolioData(trigger === 'refresh'),
    'closed-history': () => currentAccountRole === 'admin' ? syncAdminClosedHistory('scheduler') : false,
    'guest-projection': () => currentAccountRole === 'guest' ? pullGuestPortfolioSnapshot() : false,
    'portfolio-checkpoint': () => currentAccountRole === 'admin' ? pushStateToCloud(true, false) : false
  },
  refreshQuotes: () => refreshAllLivePrices(),
  refreshSupplemental: () => refreshSupplementalPortfolioData(),
  syncState: () => currentAccountRole === 'admin' ? pushStateToCloud(true, false) : undefined,
  syncHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('scheduler') : undefined,
  onPageDataError: (_domain, error) => logSafeDiagnostic('warn', 'startup', error),
  onRefreshError: (_source, error) => {
    logSafeDiagnostic('warn', 'broker-data', error);
  }
});

const portfolioStartupLifecycleRuntime = createPortfolioStartupLifecycleRuntime({
  getAccountRole: () => currentAccountRole,
  isDocumentVisible: () => !document.hidden,
  applyOvernightRollover,
  refreshOnVisibilityChange: () => portfolioAutoRefresh.onVisibilityChange(),
  setStartupState: (visible, failed) => emitUiEvent('app:startup-state', { visible, failed }),
  retryStartup: () => initApp(),
  continueStartupOffline: () => continueStartupOffline(),
  repairBrowserAppCache: () => repairCurrentBrowserAppCache(),
  addVisibilityChangeListener: (listener) => {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
  scheduleInterval: (callback, delayMs) => setInterval(callback, delayMs),
  clearScheduledInterval: (handle) => clearInterval(handle)
});

function setQuoteRefreshInterval(interval: number | string): number {
  const role = currentAccountRole;
  const fallback = role === 'guest'
    ? DEFAULT_GUEST_REFRESH_INTERVAL_MS
    : DEFAULT_ADMIN_REFRESH_INTERVAL_MS;
  const intervalMs = normalizeQuoteRefreshInterval(interval, fallback);

  // An offline/unauthenticated session must not overwrite an administrator's preference.
  if (role) saveQuoteRefreshInterval(intervalMs, role);
  portfolioAutoRefresh.configure(intervalMs, role);
  return intervalMs;
}


const portfolioBackupController = createPortfolioBackupController({
  getState: () => portfolioStore.getState(),
  commitState: (snapshot) => portfolioStore.importState(snapshot),
  pushCloudState: (forceImmediate, announceProgress) => pushStateToCloud(forceImmediate, announceProgress),
  renderBoard,
  logDiagnostic: (level, error) => logSafeDiagnostic(level, 'browser-storage', error),
  logAppMessage,
  translateText: (message) => translateText(message, getAppLanguage()),
  showToast: (message, tone) => showToast(message, tone),
  confirm: (message) => confirm(message)
});

function exportBackupJSON(): void {
  portfolioBackupController.exportJSON();
}

function importBackupFile(file: File): Promise<void> {
  return portfolioBackupController.importFile(file);
}

let appInitialized = false;

function hideStartupLoading() {
  emitUiEvent('app:startup-state', { visible: false, failed: false });
}

setSecretGetter(() => getGatewaySecret());

const authSessionState = createAuthSessionStateStore();

const portfolioSessionRuntime = createPortfolioSessionRuntime({
  getCurrentUser,
  getAccountRole: () => currentAccountRole,
  getAccountId: () => currentAccountId,
  setAccountRole: (role) => {
    if (currentAccountRole !== role) {
      stopFreedomQuoteStreamRuntime();
      stopFreedomAccountStreamRuntime();
    }
    currentAccountRole = role;
  },
  setAccountId: (accountId) => {
    if (currentAccountId !== accountId) {
      stopFreedomQuoteStreamRuntime();
      stopFreedomAccountStreamRuntime();
    }
    currentAccountId = accountId;
  },
  setCloudWritePermission: (allowed) => { canWriteCloudState = allowed; },
  setSessionIdentity: (identity) => currentAccountSessionGuard.setIdentity(identity),
  cancelPendingApiReads,
  clearCloudEncryptionSecretCache,
  clearPendingCloudWrite: () => {
    cloudSyncController.clearPendingCloudWrite();
  },
  activateWorkspaceStorage: async (user) => {
    // Remove the previous identity's in-memory portfolio before any asynchronous
    // storage work. Do not persist this temporary blank over the outgoing scope.
    if (!portfolioStore.replaceWorkspace(createBlankPortfolioState(), false)) {
      throw new Error('The previous portfolio workspace could not be cleared safely.');
    }
    
    const scope = user.role === 'admin' ? 'owner' : 'guest:' + user.id;
    await activatePortfolioStorageScope(scope, { migrateLegacy: user.role === 'admin' });

    // A newer identity may have superseded this queued storage transition.
    // Never hydrate or publish the stale user's workspace.
    if (currentAccountRole !== user.role || currentAccountId !== user.id) return;

    const blank = createBlankPortfolioState();
    const saved = loadSavedState(blank);
    const history = loadSavedHistory();
    const workspace: PortfolioState = {
      ...blank,
      ...saved,
      // Persisted history is untrusted input; normalize it through the same
      // broker adapters used by the live history-sync path before importing.
      brokerExecutedTrades: freedomBrokerAdapter.normalizeExecutions(
        history.brokerExecutedTrades,
        { source: 'cache' }
      ).data,
      cashflows: normalizeSavedFreedomCashflows(history.cashflows)
    };
    if (!portfolioStore.replaceWorkspace(workspace, false)) {
      throw new Error('The authenticated portfolio workspace could not be loaded safely.');
    }
      },
  clearWorkspaceForSignedOutSession: async () => {
    // A signed-out identity must not keep a previous account's workspace visible.
    portfolioStore.replaceWorkspace(createBlankPortfolioState(), false);
    try {
      await activatePortfolioStorageScope('offline');
    } catch {
      // Keep the authentication flow available if local storage is unavailable.
    }
  },
  emitUserChanged: (user) => authSessionState.setCurrentUser(user),
  showAuthContainer,
  showToast,
  translate: (message) => translateText(message, getAppLanguage()),
  logSafeDiagnostic: (error) => logSafeDiagnostic('warn', 'auth', error),
  logoutAccount,
  clearSavedGatewaySecret: () => saveGatewaySecret(''),
  persistGatewaySecret,
  clearStoreGatewaySecret: () => portfolioStore.setState({ gatewaySecret: '' }),
  reloadPage: () => window.location.reload()
});
const { publishCurrentUser, requireAdmin } = portfolioSessionRuntime;

const portfolioAuthenticationRuntime = createPortfolioAuthenticationRuntime({
  prepareStartupBundle: prepareSessionStartupBundle,
  validateGatewaySecret,
  saveGatewaySecret,
  publishCurrentUser,
  getAccountRole: () => currentAccountRole,
  isAppInitialized: () => appInitialized,
  setAppInitialized: (initialized) => { appInitialized = initialized; },
  persistGatewaySecret,
  setPortfolioGatewaySecret: (secret) => portfolioStore.setState({ gatewaySecret: secret }),
  showToast,
  setActiveView,
  beginWorkspaceSync: () => { initialWorkspaceSyncSettled = false; },
  completeWorkspaceSync: settleInitialWorkspaceSync,
  resolveRefreshInterval: (role) => getQuoteRefreshInterval(
    role === 'guest' ? DEFAULT_GUEST_REFRESH_INTERVAL_MS : DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
    role
  ),
  setQuoteRefreshInterval,
  pullGuestPortfolioSnapshot,
  pullAdminPortfolioSnapshot: () => syncCloudState('pull'),
  refreshAllLivePrices: () => refreshAllLivePrices(true),
  startApp,
  hideAuthContainer
});

export async function handleSaveGatewaySecret(secret: string): Promise<boolean> {
  return portfolioAuthenticationRuntime.handleSaveGatewaySecret(secret);
}

function renderAuthModal(isOpen: boolean) {
  // App owns the auth overlay inside the main Preact tree. Communicate visibility
  // as state rather than mounting a second Preact root into a sibling container.
  emitUiEvent('auth:visibility', { isOpen });
}

function showAuthContainer() {
  renderAuthModal(true);
}

function hideAuthContainer() {
  renderAuthModal(false);
}

const portfolioAuthenticatedStartupRuntime = createPortfolioAuthenticatedStartupRuntime({
  beginWorkspaceActivation: () => cloudSyncController.beginWorkspaceActivation(),
  loadBrokerRules: loadTradernetRules,
  publishCurrentUser,
  clearAccountIdentity: () => {
    stopFreedomQuoteStreamRuntime();
    stopFreedomAccountStreamRuntime();
    currentAccountRole = null;
    currentAccountId = null;
    canWriteCloudState = false;
  },
  initializeOfflineHistoryStorage: () => initializeSavedHistoryStorage(),
  setGatewaySecret: (secret) => { portfolioStore.setState({ gatewaySecret: secret }); },
  getAccountRole: () => currentAccountRole,
  getActiveView: () => String(portfolioStore.getState().activeView || ''),
  // The encrypted owner snapshot cannot reveal a trustworthy target view
  // before the account-scoped IndexedDB partition is active. Preload the safe
  // role default, then preload the real restored view after activation.
  getPreparedStartupContext: getStartupBundleContext,
  preloadDeskChunks: (view, role) => {
    void preloadDeskChunks(view, role).catch((error) => {
      logSafeDiagnostic('warn', 'startup', error);
    });
  },
  getTrackedQuoteSymbols: () => {
    const current = portfolioStore.getState();
    const tickers = currentAccountRole === 'guest'
      ? (current.guestPortfolioSnapshot?.tranches || []).map((tranche) => tranche.ticker)
      : currentAccountRole === 'admin'
        ? [
          ...Object.keys(current.positions || {}),
          ...(current.cashCushion?.holdings || []).map((holding) => holding.ticker),
          ...(current.cashStocks || []).map((holding) => holding.ticker)
        ]
        : [];
    return Array.from(new Set(tickers
      .filter((ticker): ticker is string => typeof ticker === 'string')
      .map((ticker) => ticker.trim().toUpperCase())
      .filter(Boolean)));
  },
  refreshNewTrackedQuotes: async (tickers) => {
    const sessionKey = currentAccountRole && currentAccountId
      ? `${currentAccountRole}:${currentAccountId}`
      : '';
    if (!sessionKey || tickers.length === 0) return;
    const result = await refreshTrackedQuotes(
      tickers,
      Date.now(),
      (ticker, price, sourceName, updatedAt, quoteDetails, requestStartedAt) => {
        const activeSessionKey = currentAccountRole && currentAccountId
          ? `${currentAccountRole}:${currentAccountId}`
          : '';
        if (activeSessionKey !== sessionKey) return false;
        return recordTrackedPrice(ticker, price, sourceName, updatedAt, quoteDetails, requestStartedAt);
      },
      false,
      sessionKey,
      Date.now,
      QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
    );
    const currentSessionKey = currentAccountRole && currentAccountId
      ? `${currentAccountRole}:${currentAccountId}`
      : '';
    if (currentSessionKey !== sessionKey) return;
    if (result.updatedCount > 0) {
      saveState(portfolioStore.getState());
      renderBoard();
    }
  },
  pullGuestPortfolioSnapshot: async () => {
    try {
      const succeeded = await pullGuestPortfolioSnapshot();
      if (succeeded) pageDataLoadingCoordinator.markResourceFresh('guest-projection');
      return succeeded;
    } finally {
      settleInitialWorkspaceSync();
    }
  },
  importSavedAdminWorkspace: () => {
    // publishCurrentUser resolves only after activateWorkspaceStorage has
    // already loaded this owner's scoped snapshot and history. Do not re-read
    // or re-persist the same local workspace during startup.
      },
  applyOvernightRollover,
  pullSharedCloudState: async (onSnapshotApplied) => {
    try {
      setCloudStatus('syncing', 'CHECKING...');
      return await syncCloudState('pull', {
        protectLocalEditsDuringPull: true,
        cloudAuthoritative: true,
        skipUnchangedSnapshotOnStartup: true,
        onSnapshotApplied
      });
    } finally {
      settleInitialWorkspaceSync();
    }
  },
  getInitialQuoteRefreshInterval: (role) => getQuoteRefreshInterval(
    role === 'guest' ? DEFAULT_GUEST_REFRESH_INTERVAL_MS : DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
    role === 'guest' ? 'guest' : 'admin'
  ),
  setQuoteRefreshInterval,
  configureAdminRollover: (enabled) => portfolioStartupLifecycleRuntime.configureAdminRollover(enabled),
  beginInitialQuoteRefresh: () => { initialQuoteRefreshPending = true; },
  showGuestBalanceView: () => setActiveView('BALANCE'),
  showSavedAdminView: () => switchView(portfolioStore.getState().activeView),
  scrollWorkspace: () => document.getElementById('mainTerminalView')?.scrollIntoView({ behavior: 'auto', block: 'start' }),
  refreshLivePrices: () => {
    // The accepted workspace snapshot is ready. Load only the restored page's
    // resources in the background; do not make the shell wait for providers.
    launchBackgroundTask(
      () => pageDataLoadingCoordinator.requestPage(portfolioStore.getState().activeView, 'startup'),
      (error) => logSafeDiagnostic('warn', 'startup', error)
    );
    return Promise.resolve();
  },
  finishInitialQuoteRefresh: () => { initialQuoteRefreshPending = false; },
  renderBoardAnalystConsensus: () => renderBoardAnalystConsensus(getMarketInsightsTicker(portfolioStore.getState())),
  recoverPendingCloudWrites: async () => {
    // Only the owner workspace may release its deferred cloud writes.
    if (currentAccountRole === 'admin') releaseStartupCloudWrites();
  },
  onWorkspaceSyncSettled: () => emitUiEvent('app:initial-workspace-sync-settled'),
  hideStartupLoading,
  reportBackgroundStartupError: (_task, error) => {
    logSafeDiagnostic('warn', 'startup', error);
  }
});

async function startApp(secret: string) {
  // Reset for every authenticated workspace activation, including account switches.
  initialWorkspaceSyncSettled = false;
  await portfolioAuthenticatedStartupRuntime.startApp(secret);
}

const adminGuestPreviewRuntime = createAdminGuestPreviewRuntime({
  getAccountRole: () => currentAccountRole,
  getActiveGatewaySecret: () => getGatewaySecret(),
  getActiveView: () => String(portfolioStore.getState().activeView || ''),
  setActiveGatewaySecret: setGatewaySecret,
  setPortfolioGatewaySecret: (secret) => portfolioStore.setState({ gatewaySecret: secret }),
  setActiveView,
  startPreviewSession: startAdminGuestPreviewSession,
  endPreviewSession: endAdminGuestPreviewSession,
  getUserForGatewaySecret,
  clearSavedGatewaySecret: async () => {
    saveGatewaySecret('');
    await persistGatewaySecret();
  },
  startWorkspace: startApp,
  showAuthContainer,
  showToast: (message, variant) => {
    showToast(translateText(message, getAppLanguage()), variant);
  }
});

const portfolioStartupRuntime = createPortfolioStartupRuntime({
  isInitialized: () => appInitialized,
  setInitialized: (initialized) => { appInitialized = initialized; },
  restoreGatewaySecret,
  validateGatewaySecret,
  getAuthStatus,
  clearSavedGatewaySecret: () => saveGatewaySecret(''),
  persistGatewaySecret,
  loadBrokerRules: loadTradernetRules,
  clearUnresolvedWorkspace: () => {
    portfolioStore.importState(createBlankPortfolioState());
      },
  showBalanceView: () => switchView('BALANCE'),
  hideStartupLoading,
  showAuthContainer,
  hideAuthContainer,
  startApp,
  onUnauthenticatedStartupSettled: () => emitUiEvent('app:initial-workspace-sync-settled'),
  onStartupFailure: (error) => {
    logSafeDiagnostic('error', 'startup', error);
    showStartupFailure();
  }
});

export function prepareStartup(): Promise<PortfolioStartupPreparation> {
  return portfolioStartupRuntime.prepareStartup();
}

export async function initApp(
  preparation?: Promise<PortfolioStartupPreparation>
): Promise<void> {
  await portfolioStartupRuntime.initApp(preparation);
}

function showStartupFailure() {
  emitUiEvent('app:startup-state', { visible: true, failed: true });
}

const portfolioSyncController = createPortfolioSyncController({
  getAccountRole: () => currentAccountRole,
  getAccountSessionKey: () => {
    const session = currentAccountSessionGuard.capture();
    return session ? `${session.identity}:${session.generation}` : null;
  },
  refreshBrokerAccount: () => portfolioBrokerRefreshRuntime.refreshAccountInfo(),
  refreshExecutedTrades: () => portfolioBrokerRefreshRuntime.refreshExecutedTrades('interactive'),
  refreshActiveOrders: () => portfolioBrokerRefreshRuntime.refreshActiveOrders(),
  refreshQuotes: () => refreshAllLivePrices(true),
  pushCloud: () => pushStateToCloud(true, true),
  syncClosedHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('manual') : Promise.resolve(false),
  pullGuestSnapshot: () => refreshGuestPortfolioSnapshot(),
  translateText,
  showToast,
  logAppMessage,
  getSyncStatus: getCloudSyncStatus,
  setSyncStatus: setCloudSyncStatus
});

export const applicationRuntime: ApplicationRuntime = {
  auth: createAuthSessionController({
    state: authSessionState,
    publishCurrentUser: async () => {
      await portfolioSessionRuntime.publishCurrentUser();
      return authSessionState.getCurrentUser();
    },
    requireAdmin: (action) => portfolioSessionRuntime.requireAdmin(action),
    saveGatewaySecret: (secret) => handleSaveGatewaySecret(secret),
    logout: async () => { portfolioSessionRuntime.logout(); },
    startGuestPreview: async (userId) => { await adminGuestPreviewRuntime.start(userId); },
    returnToAdminPreview: async () => { await adminGuestPreviewRuntime.returnToAdmin(); },
    continueOffline: async () => { portfolioStartupLifecycleRuntime.continueOffline(); },
    retryStartup: async () => { portfolioStartupLifecycleRuntime.retryStartup(); },
    repairBrowserCache: () => portfolioStartupLifecycleRuntime.repairBrowserCache()
  }),
  sync: createSyncController({
    manualSync: portfolioSyncController,
    requestPageData: (view, trigger, section) => pageDataLoadingCoordinator.requestPage(view, trigger, section),
    pushCloudState: (force, immediate) => pushStateToCloud(force, immediate),
    syncCloudState: (mode, options) => syncCloudState(mode, options),
    savePortfolioSettings: async (settings) => {
      if (!await portfolioSessionRuntime.requireAdmin('change portfolio planning settings')) return false;
      if (!portfolioStore.setState({ portfolioSettings: normalizePortfolioSettings(settings) })) {
        showToast(translateText('Portfolio settings could not be saved.', getAppLanguage()), 'error');
        return false;
      }
      void pushStateToCloud();
      showToast(translateText('Portfolio settings saved.', getAppLanguage()), 'success');
      renderBoard();
      return true;
    },
    resetPortfolioSettings: async () => {
      if (!await portfolioSessionRuntime.requireAdmin('reset portfolio planning settings')) return false;
      if (!portfolioStore.setState({ portfolioSettings: DEFAULT_PORTFOLIO_SETTINGS })) {
        showToast(translateText('Portfolio settings could not be reset.', getAppLanguage()), 'error');
        return false;
      }
      void pushStateToCloud();
      showToast(translateText('Portfolio settings restored to defaults.', getAppLanguage()), 'success');
      renderBoard();
      return true;
    },
    saveBrokerRules: async (values) => {
      if (!await portfolioSessionRuntime.requireAdmin('change broker rules')) return false;
      saveBrokerRuleInputs(values);
      return true;
    },
    resetBrokerRules: async () => {
      if (!await portfolioSessionRuntime.requireAdmin('reset broker rules')) return false;
      resetBrokerRules();
      return true;
    },
    saveApiKeys: async (secret) => {
      if (!await portfolioSessionRuntime.requireAdmin('change broker credentials')) return false;
      let saved = false;
      try {
        saved = await saveApiKeys({ secret, showToast: showToastWithStringVariant, logAppMessage });
        if (saved) {
          portfolioStore.setState({ gatewaySecret: secret.trim() });
          await syncCloudState('pull');
        }
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), 'error');
      }
      return saved;
    },
    changeRefreshInterval: async (intervalMs, refreshNow) => {
      const normalized = setQuoteRefreshInterval(intervalMs);
      emitUiEvent('settings:refresh-interval-changed', { intervalMs: normalized });
      if (refreshNow && normalized > 0) await portfolioAutoRefresh.refreshNow();
      return normalized;
    },
    exportBackup: async () => {
      if (await portfolioSessionRuntime.requireAdmin('export portfolio backups')) exportBackupJSON();
    },
    resetWorkspace: async () => {
      if (await portfolioSessionRuntime.requireAdmin('reset the portfolio')) resetToBlankState();
    },
    importBackup: async (file) => {
      if (await portfolioSessionRuntime.requireAdmin('import portfolio backups')) await importBackupFile(file);
    }
  }),
  marketData: createMarketDataController({
    refreshLivePrices: (force) => refreshAllLivePrices(force === true),
    startFreedomAccountStream: (sessionKey) => startFreedomAccountStreamForSession(sessionKey),
    syncBrokerNetAssetsHistory: () => brokerNetAssetsHistoryController.sync(),
    status: marketDataStatusStore,
    onNetAssetsPeriodChanged: (change) => brokerNetAssetsHistoryController.onPeriodChanged(change),
    setQuoteRefreshInterval: (intervalMs) => setQuoteRefreshInterval(intervalMs),
    refreshNow: () => portfolioAutoRefresh.refreshNow()
  }),
  navigation: createNavigationController({
    getAccountRole: () => currentAccountRole,
    getActiveView: () => portfolioStore.getState().activeView,
    setActiveView,
    refreshLivePrices: () => refreshAllLivePrices(true),
    scrollWorkspace: () => document.getElementById('mainTerminalView')?.scrollIntoView({ behavior: 'auto', block: 'start' })
  })
};

function bindStartupActions(): void {
  portfolioStartupLifecycleRuntime.bind();
}
bindStartupActions();

async function continueStartupOffline() {
  appInitialized = true;
  portfolioStore.setState({ gatewaySecret: '' });
  try {
    await startApp('');
  } catch (error) {
    appInitialized = false;
    logSafeDiagnostic('error', 'startup', error);
    showStartupFailure();
  }
}
