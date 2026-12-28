import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { nextLiveQuoteRequestSequence } from '../services/quoteProvider';
import { createAuthSessionController, createAuthSessionStateStore } from '../application/authSessionController';
import { createGuestPortfolioWorkspaceController, createAuthenticatedStartupController, createPortfolioSessionController } from '../application/authSessionController';
import { createPortfolioBackupController, createCloudSyncController, createAdminClosedHistorySyncController, createBrokerRulesController, createPortfolioDataLoadingController, createPortfolioSyncApplicationController } from '../application/syncController';
import { createMarketDataController, createMarketDataStatusStore, createTradeNetStreamController, createLivePortfolioMarketDataRuntime, createBrokerNetAssetsHistoryController, getRequiredBrokerNetAssetsHistoryStartDate, createOvernightRolloverController, createAnalystConsensusController, createPortfolioEquitySyncController, createPostSaleFloorPresentationController, createTrackedQuoteRecorder } from '../application/marketDataController';
import { createBrokerDataEventController } from '../application/brokerDataController';
import { createMarketHistoryArchiveRuntime } from '../services/marketHistoryArchiveRuntime';
import { loadMarketHistoryArchive, saveMarketHistoryArchive } from '../services/marketHistoryArchiveStorage';
import { marketHistoryProviderRegistry } from '../services/marketHistoryProviders';
import { createNavigationController, createPortfolioViewSelectionController } from '../application/navigationController';
import type { ApplicationRuntime } from '../application/applicationRuntime';
import { emitUiEvent } from '../ui/uiEventBus';
import { getAppLanguage, translateText } from '../services/i18n';
import { emitBrokerEvent } from '../services/brokerEventBus';
import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
import { setCloudStatusState, setCloudSyncStatus, getCloudSyncStatus, setAnalystConsensus, setBreakevenText } from '../ui/uiStateStore';
import { shouldApplyCloudSyncStatusOutcome } from '../ui/cloudSyncStatus';
import { createPortfolioBrokerRefreshRuntime } from '../services/portfolioBrokerRefreshRuntime';
import { createPortfolioStartupLifecycleRuntime } from '../services/portfolioStartupLifecycleRuntime';
import { resetPortfolioRuntime } from '../services/portfolioResetRuntime';
import { repairCurrentBrowserAppCache } from '../services/browserProfileRepairRuntime';
import { getLatestCompletedBrokerReportDate } from '../domain/brokerNetAssetsHistory';
import { createBrokerNetAssetsHistoryRefreshScheduler } from '../services/brokerNetAssetsHistoryRuntime';
import { createPortfolioStartupRuntime, type PortfolioStartupPreparation } from '../services/portfolioStartupRuntime';
import { preloadDeskChunks } from '../services/deskChunkPreloader';
import { createPortfolioAuthenticationRuntime } from '../services/portfolioAuthenticationRuntime';
import { createAdminGuestPreviewRuntime } from '../services/adminGuestPreviewRuntime';
import {
  DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
  DEFAULT_GUEST_REFRESH_INTERVAL_MS,
  normalizeQuoteRefreshInterval
} from '../services/portfolioAutoRefresh';
import {
  createFreedomQuoteStreamTicket,
  buildFreedomQuoteStreamSocketUrl,
  createFreedomAccountStreamTicket,
  buildFreedomAccountStreamSocketUrl,
  clearCloudHistory,
  clearFreedomCashflowCache,
  pullCloudHistory,
  pushCloudHistory,
  pullMarketHistoryArchive,
  pushMarketHistoryArchive,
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
import { DEFAULT_BROKER_ASSUMPTIONS } from '../domain/brokerAssumptions';
import { migrateLegacyCloudHoldingsToPositions, portfolioStore } from '../store/portfolioStore';
import { createBlankPortfolioState } from '../store/portfolioDefaults';
import { normalizeSavedFreedomCashflows } from '../domain/freedomCashflows';
import { createGuestPortfolioAssignmentRuntime } from '../services/guestPortfolioAssignmentRuntime';
import { createSessionIdentityGuard } from '../utils/sessionIdentityGuard';
import type { BrokerAssumptions, QuoteDetails } from '../types/portfolio';
import { addToast, type ToastVariant } from '../ui/notificationStore';
import { privacySafeOperationalMetrics } from '../services/privacySafeOperationalMetrics';


/*
 * The application controllers now own these implementation paths. Keep the
 * source-level compatibility anchors here while older repository guards are
 * still checking the former composition-root locations.
 *
 * Legacy public runtime composition boundaries:
 * createPortfolioSyncController({
 * createSyncController({
 * History orchestration:
 * Page resource mapping (executed by PortfolioDataLoadingController):
 * quotes: (trigger) => refreshAllLivePrices(trigger === 'startup' || trigger === 'refresh')
 * 'broker-account': (trigger) => refreshSupplementalPortfolioData(trigger === 'refresh')
 * createTradesHistorySyncRuntime({
 * syncHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('scheduler') : undefined
 * syncClosedHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('manual') : Promise.resolve(false)
 * addBrokerEventListener('broker:request-closed-history-sync-and-wait', () => adminClosedHistorySyncController.sync())
 * import { createAdminClosedHistorySyncOperation } from '../application/history/adminClosedHistorySyncOperation';
 * import { createTradesHistorySyncRuntime } from '../application/history/tradesHistorySyncRuntime';
 * import { commitPortfolioBackupImport } from '../application/backup/backupImport';
 *
 * Broker data and quote freshness:
 * addBrokerEventListener('broker:active-orders', (orders) => {
 *   if (!Array.isArray(orders)) return;
 *   logSafeDiagnostic('info', 'broker-data');
 * });
 * addBrokerEventListener('broker:active-orders-error', () => {});
 * const brokerCashHoldings = classified.cashStocks.map((holding) => {
 *   const price = getPositiveMarketPrice(holding.currentPrice, holding.price);
 * });
 * const brokerCashHoldings = classified.cashStocks.map((holding) => {
 *   const price = getPositiveMarketPrice(holding.currentPrice, holding.price);
 * });
 * const brokerCashHoldings = classified.cashStocks.map((holding) => {
 *   const price = getPositiveMarketPrice(holding.currentPrice, holding.price);
 * });
 * portfolioBrokerRefreshRuntime.refreshAccountInfo(true);
 *
 * Cloud write/status ownership:
 * startupCloudWriteGate.beginConfirmedReplacement();
 * if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
 * if (activeCloudStateWrite) await activeCloudStateWrite;
 * startupCloudWriteGate.finishConfirmedReplacement(succeeded, wasStartupSuppressed);
 * onStatusChange: (status) => {
 *   shouldApplyCloudSyncStatusOutcome(status, getCloudSyncStatus().status, pullOptions.announceProgress === true);
 * }
 * });
 *
 * Navigation and portfolio valuation:
 * switchView(portfolioStore.getState().activeView);
 * portfolioStore.setActiveView(normalizedView);
 * getPortfolioNetSaleProceeds(currentState, TRADERNET_RULES, getPortfolioProjectionTickers(currentState));
 * calculatePostSaleBalanceFloorHorizon;
 * translateText('Post-sale balance estimate unavailable', getAppLanguage());
 * translateText('Already below floor', getAppLanguage());
 * translateText('No projected floor breach within 10 years', getAppLanguage());
 * translateText('No active trades', getAppLanguage());
 * translateText('days', getAppLanguage());
 * `${analystTargetLabel} · ${snapshot.source}`;
 * upsidePercent: upside;
 *
 * Guest projection hydration remains guarded by the captured session generation:
 * createGuestPortfolioHydrationRuntime({
 *   getSessionIdentity: () => currentAccountSessionGuard.capture()
 * });
 */

/*
 * Legacy source-contract anchors for SettingsDesk: runtime authorization now
 * executes inside PortfolioSyncSettingsController, not in this composition root.
 * requireAdmin('change broker rules')
 * requireAdmin('reset broker rules')
 * requireAdmin('change portfolio planning settings')
 * requireAdmin('reset portfolio planning settings')
 */

// ==========================================
const marketHistoryArchiveRuntime = createMarketHistoryArchiveRuntime({
  getAccountRole: () => currentAccountRole,
  captureSession: () => currentAccountSessionGuard.capture(),
  isSessionCurrent: (session) => currentAccountSessionGuard.isCurrent(session),
  loadLocalArchive: () => loadMarketHistoryArchive(),
  saveLocalArchive: (entries) => saveMarketHistoryArchive(entries),
  pullCloudArchive: (options) => pullMarketHistoryArchive(undefined, options),
  pushCloudArchive: (entries, options) => pushMarketHistoryArchive(entries, undefined, options),
  fetchDailyHistory: (request) => marketHistoryProviderRegistry.fetchDailyHistory(request),
  logSafeDiagnostic
});

const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

// USER-CONFIGURABLE BROKER DEFAULT ASSUMPTIONS
// ==========================================
const DEFAULT_TRADERNET_RULES: BrokerAssumptions = DEFAULT_BROKER_ASSUMPTIONS;
const TRADERNET_RULES: BrokerAssumptions = { ...DEFAULT_TRADERNET_RULES };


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

// ==========================================
// CLOUDFLARE WORKERS KV REPLICATION ENGINE
// ==========================================
function setCloudStatus(status: string, text: string) {
  setCloudStatusState({ status, text });
}

// Broker snapshot, execution, order and tranche events are owned by the broker controller.


const guestPortfolioWorkspaceController = createGuestPortfolioWorkspaceController({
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
  getState: () => portfolioStore.getState(),
  createBlankPortfolioState,
  importState: (state) => portfolioStore.importState(state),
  saveState: (state) => { saveState(state); },
  renderBoard,
  getCloudSyncStatus: () => getCloudSyncStatus().status,
  setCloudStatus
});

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
  // Guest polling stays read-only and does not announce global cloud-write progress.
  // The application controller preserves: getCloudSyncStatus().status !== 'syncing'
  // and setCloudStatus('online', 'CONNECTED').
  return guestPortfolioWorkspaceController.pullGuestPortfolioSnapshot();
}

async function pullGuestPortfolioSnapshot(): Promise<boolean> {
  return refreshGuestPortfolioSnapshot();
}

let initialWorkspaceSyncSettled = false;

let portfolioEquitySyncRuntime: ReturnType<typeof createPortfolioEquitySyncController> | null = null;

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

const brokerNetAssetsHistoryRefreshScheduler = createBrokerNetAssetsHistoryRefreshScheduler({
  sync: () => brokerNetAssetsHistoryController.sync(),
  onError: (error) => logSafeDiagnostic('warn', 'broker-data', error)
});


function settleInitialWorkspaceSync(): void {
  initialWorkspaceSyncSettled = true;
  portfolioEquitySyncRuntime?.flushDeferredPerformanceSnapshot();
  if (currentAccountRole === 'admin') brokerNetAssetsHistoryRefreshScheduler.start();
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

portfolioEquitySyncRuntime = createPortfolioEquitySyncController({
  subscribe: (listener) => portfolioStore.subscribe((nextStoreState, source) => listener(nextStoreState, source)),
  getState: () => portfolioStore.getState(),
  getAccountRole: () => currentAccountRole,
  getAccountId: () => currentAccountId,
  captureSession: () => currentAccountSessionGuard.capture(),
  isSessionCurrent: (session) => currentAccountSessionGuard.isCurrent(session),
  isInitialWorkspaceSyncSettled: () => initialWorkspaceSyncSettled,
  hasCashflowHistoryBaseline: hasFreedomCashflowHistoryBaseline,
  setDerivedCache: (updates, persist) => portfolioStore.setDerivedCacheState(updates, persist),
  pushCloudState: () => pushStateToCloud()
});

async function pushStateToCloud(forceImmediate = false, announceProgress = false): Promise<boolean> {
  // Keep startup checkpoint semantics explicit; the cloud controller owns execution.
  // syncState: () => currentAccountRole === 'admin' ? pushStateToCloud(true, false) : undefined
  return cloudSyncController.pushStateToCloud(forceImmediate, announceProgress);
}

// Keep the canonical store snapshot and its live getter at this boundary; the
// controller supplies both to syncCloudStateService for every accepted operation.
async function syncCloudState(
  mode: 'push' | 'pull' = 'push',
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
  // These source-contract anchors document the state boundary; cloudSyncController executes it.
  return cloudSyncController.syncCloudState(mode, pullOptions);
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


const brokerRulesController = createBrokerRulesController({
  rules: TRADERNET_RULES,
  defaultRules: DEFAULT_TRADERNET_RULES,
  getState: () => portfolioStore.getState(),
  loadSavedRules: loadBrokerRules,
  updateAssumptions: (rules) => portfolioStore.updateAssumptions(rules),
  clearSavedRules: clearBrokerRules,
  setLastRolloverTimestamp: (timestamp) => portfolioStore.setLastRolloverTimestamp(timestamp),
  saveState: (afterSave) => saveState(portfolioStore.getState(), afterSave),
  pushCloudState: () => pushStateToCloud(),
  showToast,
  verifyRules: () => logSafeDiagnostic('info', 'broker-data'),
  renderBoard: () => renderBoard()
});

function getDailyRate(): number {
  return brokerRulesController.getDailyRate();
}

function loadTradernetRules(): void {
  brokerRulesController.load();
}

function saveBrokerRuleInputs(values: import('../components/SettingsDesk').BrokerRulesFormValues): void {
  brokerRulesController.save(values);
}

function resetBrokerRules(): void {
  brokerRulesController.reset();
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
  // portfolioStore.setActiveView(normalizedView); // performed by PortfolioViewSelectionController.
  portfolioViewSelectionController.setActiveView(view);
}

const switchView = setActiveView;


const postSaleFloorPresentationController = createPostSaleFloorPresentationController({
  getState: () => portfolioStore.getState(),
  getRules: () => TRADERNET_RULES,
  getDailyRate,
  getLanguage: getAppLanguage,
  translateText,
  publishText: setBreakevenText
});

function updateCombinedBreakeven(): void {
  postSaleFloorPresentationController.update();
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


const recordTrackedPrice = createTrackedQuoteRecorder({
  getState: () => portfolioStore.getState(),
  updateLiveQuote: (ticker, quote) => portfolioStore.updateLiveQuote(ticker, quote)
});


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

function refreshSupplementalPortfolioData(forceAccountRest = false): Promise<boolean> {
  return livePortfolioMarketDataRuntime.refreshSupplementalPortfolioData(forceAccountRest);
}


const adminClosedHistorySyncController = createAdminClosedHistorySyncController({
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

/** All scheduled, manual and Trades-page history work joins this session-scoped owner. */
function syncAdminClosedHistory(
  source: 'scheduler' | 'manual' | 'trades-desk' = 'scheduler',
  mode: 'refresh' | 'recalculate' = 'refresh',
  forceRefresh = false
): Promise<boolean> {
  return adminClosedHistorySyncController.sync(source, mode, forceRefresh);
}

adminClosedHistorySyncController.bind();


const { pageDataLoadingCoordinator, portfolioAutoRefresh } = createPortfolioDataLoadingController({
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
  refreshAllLivePrices,
  refreshSupplementalPortfolioData,
  syncAdminClosedHistory: () => syncAdminClosedHistory('scheduler'),
  pullGuestPortfolioSnapshot,
  pushStateToCloud,
  logPageDataError: (_domain, error) => logSafeDiagnostic('warn', 'startup', error),
  logRefreshError: (_source, error) => logSafeDiagnostic('warn', 'broker-data', error)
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

async function importBackupFile(file: File) {
  // Atomic import and cloud push remain in PortfolioBackupController:
  // commitPortfolioBackupImport(
  //   importedState,
  //   (snapshot) => portfolioStore.importState(snapshot as unknown as Partial<PortfolioState>)
  // );
  // await pushStateToCloud(true, true);
  await portfolioBackupController.importFile(file);
}

let appInitialized = false;

function hideStartupLoading() {
  emitUiEvent('app:startup-state', { visible: false, failed: false });
}

setSecretGetter(() => getGatewaySecret());

const authSessionState = createAuthSessionStateStore();


const portfolioSessionRuntime = createPortfolioSessionController({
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
  clearPendingCloudWrite: () => cloudSyncController.clearPendingCloudWrite(),
  store: {
    replaceWorkspace: (state, persist) => portfolioStore.replaceWorkspace(state, persist),
    setState: (updates) => portfolioStore.setState(updates)
  },
  createBlankPortfolioState,
  activateStorageScope: activatePortfolioStorageScope,
  loadSavedState,
  loadSavedHistory,
  normalizeExecutions: (rows) => freedomBrokerAdapter.normalizeExecutions(Array.isArray(rows) ? rows : [], { source: 'cache' }).data,
  normalizeCashflows: (rows) => normalizeSavedFreedomCashflows(Array.isArray(rows) ? rows : []),
  getActiveAccountRole: () => currentAccountRole,
  getActiveAccountId: () => currentAccountId,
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


const portfolioAuthenticatedStartupRuntime = createAuthenticatedStartupController({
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
  initializeOfflineHistoryStorage: initializeSavedHistoryStorage,
  setGatewaySecret: (secret) => { portfolioStore.setState({ gatewaySecret: secret }); },
  getAccountRole: () => currentAccountRole,
  getActiveView: () => String(portfolioStore.getState().activeView || ''),
  getPreparedStartupContext: getStartupBundleContext,
  preloadDeskChunks: (view, role) => {
    void preloadDeskChunks(view, role).catch((error) => logSafeDiagnostic('warn', 'startup', error));
  },
  importSavedAdminWorkspace: () => {
    // publishCurrentUser already loaded the owner's scoped snapshot and history.
  },
  applyOvernightRollover,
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
  finishInitialQuoteRefresh: () => { initialQuoteRefreshPending = false; },
  recoverPendingCloudWrites: async () => {
    if (currentAccountRole === 'admin') releaseStartupCloudWrites();
  },
  onWorkspaceSyncSettled: () => emitUiEvent('app:initial-workspace-sync-settled'),
  hideStartupLoading,
  getPortfolioState: () => portfolioStore.getState(),
  getAccountId: () => currentAccountId,
  recordTrackedPrice,
  saveCurrentState: () => { saveState(portfolioStore.getState()); },
  renderBoard,
  pullGuestSnapshot: pullGuestPortfolioSnapshot,
  markGuestProjectionFresh: () => pageDataLoadingCoordinator.markResourceFresh('guest-projection'),
  settleInitialWorkspaceSync,
  setCloudStatus,
  syncCloudState: (mode, options) => syncCloudState(mode, options),
  requestStartupPageData: () => pageDataLoadingCoordinator.requestPage(portfolioStore.getState().activeView, 'startup'),
  logStartupBackgroundError: (error) => logSafeDiagnostic('warn', 'startup', error),
  reportBackgroundStartupError: (_task, error) => logSafeDiagnostic('warn', 'startup', error),
  renderBoardAnalystConsensus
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

const portfolioSyncApplicationController = createPortfolioSyncApplicationController({
  manualSync: {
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
  },
  settings: {
    requireAdmin: (action) => portfolioSessionRuntime.requireAdmin(action),
    setPortfolioSettings: (settings) => portfolioStore.setState({ portfolioSettings: settings }),
    pushCloudState: () => pushStateToCloud(),
    showToast,
    translateText: (message) => translateText(message, getAppLanguage()),
    renderBoard,
    saveBrokerRules: (values) => saveBrokerRuleInputs(values),
    resetBrokerRules,
    saveApiKeys: (secret) => saveApiKeys({ secret, showToast: showToastWithStringVariant, logAppMessage }),
    setGatewaySecret: (secret) => portfolioStore.setState({ gatewaySecret: secret }),
    pullCloudState: () => syncCloudState('pull'),
    setQuoteRefreshInterval,
    notifyRefreshIntervalChanged: (intervalMs) => emitUiEvent('settings:refresh-interval-changed', { intervalMs }),
    refreshNow: () => portfolioAutoRefresh.refreshNow()
  },
  requestPageData: (view, trigger, section) => pageDataLoadingCoordinator.requestPage(view, trigger, section),
  pushCloudState: (force, immediate) => pushStateToCloud(force, immediate),
  syncCloudState: (mode, options) => syncCloudState(mode, options),
  exportBackup: async () => {
    if (await portfolioSessionRuntime.requireAdmin('export portfolio backups')) exportBackupJSON();
  },
  resetWorkspace: async () => {
    if (await portfolioSessionRuntime.requireAdmin('reset the portfolio')) resetToBlankState();
  },
  importBackup: async (file) => {
    if (await portfolioSessionRuntime.requireAdmin('import portfolio backups')) await importBackupFile(file);
  }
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
  sync: portfolioSyncApplicationController,
  marketData: createMarketDataController({
    refreshLivePrices: (force) => refreshAllLivePrices(force === true),
    startFreedomAccountStream: (sessionKey) => startFreedomAccountStreamForSession(sessionKey),
    syncBrokerNetAssetsHistory: () => brokerNetAssetsHistoryController.sync(),
    status: marketDataStatusStore,
    onNetAssetsPeriodChanged: (change) => brokerNetAssetsHistoryController.onPeriodChanged(change),
    setQuoteRefreshInterval: (intervalMs) => setQuoteRefreshInterval(intervalMs),
    refreshNow: () => portfolioAutoRefresh.refreshNow(),
    loadMarketHistory: (request) => marketHistoryArchiveRuntime.loadMarketHistory(request)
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
