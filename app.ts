import { logSafeDiagnostic } from './src/services/safeDiagnostics';
import { emitUiEvent, addUiEventListener } from './src/ui/uiEventBus';
import { getAppLanguage, translateText } from './src/services/i18n';
import { addBrokerEventListener, emitBrokerEvent } from './src/services/brokerEventBus';
import { brokerAdapterRegistry } from './src/services/brokerAdapters/registry';
import { setBreakevenText, setCloudStatusState, setCloudSyncStatus, getCloudSyncStatus, setAnalystConsensus } from './src/ui/uiStateStore';
import { shouldApplyCloudSyncStatusOutcome } from './src/ui/cloudSyncStatus';
import {
  calculatePostSaleBalanceFloorHorizon,
  resolveCommissionConfig,
  calculateProjectedDebt,
  calculateMarginInterest,
  createPortfolioBackupSnapshot,
  normalizePortfolioBackup,
  MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS
} from './src/domain/portfolio';
import { bindPortfolioNavigationRuntime } from './src/services/portfolioNavigationRuntime';
import {
  calculateTargetUpsidePercent,
} from './src/features/quotes/sentiment';
import { nextLiveQuoteRequestSequence } from './src/services/quoteProvider';
import type { FreedomQuoteStreamRuntime } from './src/services/freedomQuoteStreamRuntime';
import { setFreedomQuoteStreamStatus } from './src/services/freedomQuoteStreamStatus';
import type { FreedomAccountStreamRuntime } from './src/services/freedomAccountStreamRuntime';
import {
  recordFreedomAccountRestProbeResult,
  resolveFreedomAccountRefreshMode
} from './src/services/freedomAccountStreamHealth';
import {
  refreshTrackedQuotes,
  QUOTE_SNAPSHOT_SUCCESS_TTL_MS,
  QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
} from './src/services/quotePolling';
import { createQuoteRefreshCoordinator } from './src/services/quoteRefreshCoordinator';
import { launchBackgroundTask } from './src/services/launchBackgroundTask';
import { bindPortfolioSyncRuntime } from './src/services/portfolioSyncRuntime';
import { createCloudStatePushCoordinator } from './src/services/cloudStatePushCoordinator';
import { createPortfolioBrokerRefreshRuntime } from './src/services/portfolioBrokerRefreshRuntime';
import { refreshBrokerSnapshotsInPriorityOrder } from './src/services/portfolioBrokerRequestRuntime';
import { createPortfolioStartupLifecycleRuntime } from './src/services/portfolioStartupLifecycleRuntime';
import { resetPortfolioRuntime } from './src/services/portfolioResetRuntime';
import { repairCurrentBrowserAppCache } from './src/services/browserProfileRepairRuntime';
import { createPortfolioEquitySyncRuntime } from './src/services/portfolioEquitySyncRuntime';
import { createTradesHistorySyncRuntime, type TradesHistorySyncMode, type TradesHistorySyncSource } from './src/services/tradesHistorySyncRuntime';
import { createPortfolioStartupRuntime, type PortfolioStartupPreparation } from './src/services/portfolioStartupRuntime';
import { createPortfolioAuthenticatedStartupRuntime } from './src/services/portfolioAuthenticatedStartupRuntime';
import { createPageDataLoadingCoordinator } from './src/services/pageDataLoadingCoordinator';
import { createStartupCloudWriteGate } from './src/services/startupCloudWriteGate';
import { createPortfolioSessionRuntime } from './src/services/portfolioSessionRuntime';
import { createPortfolioAuthenticationRuntime } from './src/services/portfolioAuthenticationRuntime';
import { createAdminGuestPreviewRuntime } from './src/services/adminGuestPreviewRuntime';
import {
  createPortfolioAutoRefreshScheduler,
  DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
  DEFAULT_GUEST_REFRESH_INTERVAL_MS,
  normalizeQuoteRefreshInterval
} from './src/services/portfolioAutoRefresh';
import { getMarketInsightsTicker, getPortfolioNetSaleProceeds, getPortfolioProjectionTickers, isCurrentMarketInsightsTicker } from './src/domain/portfolioSelectors';
import { DEFAULT_PORTFOLIO_SETTINGS, normalizePortfolioSettings } from './src/domain/portfolioSettings';
import {
  getPositiveMarketPrice,
  isValidFreeCashInput,
  isValidSignedAccountBalance
} from './src/domain/portfolioValuation';
import { commitPortfolioBackupImport } from './src/services/backupImport';
import { buildPortfolioBackupFilename, createPortfolioBackupBlob, createPortfolioBackupEnvelope, validatePortfolioBackupFileSize } from './src/services/portfolioBackupFile';
import { getLatestRolloverTimestamp, getRolloverTimestampForLocalDate, getZonedDateParts, shiftCalendarDate } from './src/domain/rolloverCalendar';
import {
  fetchYahooDeepStockData,
  createFreedomQuoteStreamTicket,
  buildFreedomQuoteStreamSocketUrl,
  createFreedomAccountStreamTicket,
  buildFreedomAccountStreamSocketUrl,
  clearCloudHistory,
  clearFreedomCashflowCache,
  pullCloudHistory,
  pushCloudHistory,
  setSecretGetter,
  syncCloudState as syncCloudStateService,
  validateGatewaySecret,
  getUserForGatewaySecret,
  getAuthStatus,
  getCurrentUser,
  listUsers,
  logoutAccount,
  startAdminGuestPreviewSession,
  endAdminGuestPreviewSession,
  clearFreedomTradeNetStreamSnapshotCache,
  getGuestPortfolioSnapshot,
  publishGuestPortfolioSnapshots as publishGuestPortfolioSnapshotsBatch,
  cancelPendingApiReads,
  clearCloudEncryptionSecretCache
} from './src/services/api';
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
} from './src/services/storage';
import {
  logAppMessage,
  showToast
} from './src/ui/notifications';
import {
  renderBoard as renderBoardUI,
} from './src/ui/renderBoard';
import { getTotalPortfolioInvested } from './src/domain/portfolioSelectors';
import { DEFAULT_BROKER_ASSUMPTIONS, normalizeBrokerAssumptions } from './src/domain/brokerAssumptions';
import { calculatePortfolioValuation } from './src/domain/portfolioValuation';
import { formatUSD } from './src/utils/formatters';
import { migrateLegacyCloudHoldingsToPositions, portfolioStore } from './src/store/portfolioStore';
import { createBlankPortfolioState } from './src/store/portfolioDefaults';
import {
  applyCashflowAllocationsToBrokerExecutions,
  applyCashflowAllocationsToClosedTrades,
  aggregateOpenBrokerMarginFeeAllocationsByTicker,
  applyCashflowAllocationsToMarginPositions,
  mergeBrokerExecutionHistory,
  preservePersistedBrokerFeeAllocations
} from './src/domain/closedHistoryFees';
import {
  getFreedomCashflowRefreshStartDate,
  mergeFreedomCashflowRows,
  normalizeSavedFreedomCashflows
} from './src/domain/freedomCashflows';
import { calculateFreedomMarginFeeAllocations, createFreedomMarginFeeAllocationInputKey } from './src/domain/freedomMarginFees';
import { buildClosedHistoryFeeAuditUpdate } from './src/domain/closedHistoryFeeAudit';
import { getLatestClosedTradeDate, getLatestClosedTradeCheckpoint } from './src/domain/tradeHistorySync';
import { applyActiveLimitSellTargets, canApplyFreedomBrokerBalance, classifyFreedomPortfolio, getActiveTrancheType, getActiveLimitSellTargets, getActiveTranchesFromTrades, normalizeActiveTrancheMix } from './src/domain/freedomPortfolio';
import { getAssignableActiveTrancheCashQuantity } from './src/domain/activeTrancheGuestAssignment';
import { createGuestPortfolioHydrationRuntime } from './src/services/guestPortfolioHydrationRuntime';
import { createGuestPortfolioAssignmentRuntime } from './src/services/guestPortfolioAssignmentRuntime';
import { createSessionIdentityGuard } from './src/utils/sessionIdentityGuard';
import type { BrokerAssumptions, PortfolioState, QuoteDetails } from './src/types/portfolio';
import { addToast } from './src/ui/notificationStore';
import { privacySafeOperationalMetrics } from './src/services/privacySafeOperationalMetrics';

// ==========================================
const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

// USER-CONFIGURABLE BROKER DEFAULT ASSUMPTIONS
// ==========================================
const DEFAULT_TRADERNET_RULES: BrokerAssumptions = DEFAULT_BROKER_ASSUMPTIONS;
const TRADERNET_RULES: BrokerAssumptions = { ...DEFAULT_TRADERNET_RULES };

let state: PortfolioState = portfolioStore.getState();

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
    state = portfolioStore.getState();
  },
  persistState: (nextState) => saveState(nextState),
  pushState: () => pushStateToGist(),
  listUsers,
  publishBatch: publishGuestPortfolioSnapshotsBatch,
  renderBoard,
  showToast,
  logError: (_message, error) => logSafeDiagnostic('error', 'broker-data', error),
  logAppMessage
});
guestPortfolioAssignmentRuntime.bind();
let gistSyncTimeout: ReturnType<typeof setTimeout> | null = null;
let guestCloudRefreshInFlight: Promise<unknown> | null = null;
let lastRenderedDeskView: string | null = null;
let initialQuoteRefreshPending = false;
const boardAnalystSnapshots = new Map<string, any>();
const boardAnalystErrors = new Map<string, any>();
const boardAnalystRequests = new Map<string, Promise<void>>();
const BOARD_ANALYST_CACHE_TTL_MS = 5 * 60 * 1000;
const BOARD_ANALYST_RETRY_MS = 60 * 1000;

// Broker requests are coordinated through a typed adapter shared by manual sync
// and scheduled account refreshes. Broker response handlers remain app-owned.
const portfolioBrokerRefreshRuntime = createPortfolioBrokerRefreshRuntime();

// Automatic quote and supplemental-data cadence is centralized in the
// role-aware portfolio auto-refresh scheduler.

// Cached broker limit prices must win over default targets during asynchronous refreshes.
let activeLimitSellTargets: Record<string, number> = {};
let activeOrdersRefreshWarned = false;

// ==========================================
// CLOUDFLARE WORKERS KV REPLICATION ENGINE
// ==========================================
function setCloudStatus(status: string, text: string) {
  setCloudStatusState({ status, text });
}

// Freedom is authoritative for broker-reported account balance, aggregate
// holdings and available broker prices. App-owned lots/cost basis remain local.
addBrokerEventListener('broker:account-info', (snapshot) => {
  if (currentAccountRole !== 'admin') return;
  if (!snapshot || snapshot.loaded !== true || !Array.isArray(snapshot.positions) || !Array.isArray(snapshot.balances)) return;
  const current = portfolioStore.getState();
  const executedTrades = Array.isArray(current.brokerExecutedTrades) ? current.brokerExecutedTrades : undefined;
  const classified = classifyFreedomPortfolio(
    snapshot,
    current.positions || {},
    current.cashCushion?.holdings || [],
    current.activeTrancheTypes || {},
    Date.now(),
    executedTrades,
    resolveCommissionConfig(TRADERNET_RULES),
    current.activeTrancheMixes || {},
    current.portfolioSettings
  );
  const brokerCashHoldings = classified.cashStocks.map((holding) => {
    const price = getPositiveMarketPrice(holding.currentPrice, holding.price);
    return {
      ...holding,
      // The compatibility projection stores numeric shares/prices even though
      // imported cash-cushion rows may retain numeric strings.
      shares: Number(holding.shares) || 0,
      currentPrice: price ?? (typeof holding.currentPrice === 'number' ? holding.currentPrice : undefined),
      ...(price !== null ? { price } : {})
    };
  });
  const usdBalance = snapshot.balances.find((item) =>
    String(item.currency ?? '').toUpperCase() === 'USD' && Number.isFinite(Number(item.amount))
  );
  const positionIntegrityIssues = classified.positionIntegrityIssues || [];
  const canApplyBrokerBalance = canApplyFreedomBrokerBalance(positionIntegrityIssues);
  const positionIntegrityWarnings = positionIntegrityIssues.length
    ? ['One or more broker positions have unverified direction or incomplete long-position history; the previous tracked values were retained.']
    : [];

  portfolioStore.setState({
    brokerAccountInfo: {
      ...snapshot,
      // Short proceeds or unresolved position effects can change available cash.
      // Retain the last accepted broker balance until every affected ticker is understood.
      balances: canApplyBrokerBalance ? snapshot.balances : current.brokerAccountInfo?.balances || [],
      receivedAt: Date.now(),
      status: 'current',
      quality: canApplyBrokerBalance ? 'complete' : 'partial',
      snapshotQuality: 'complete',
      positionIntegrityIssues,
      warnings: positionIntegrityWarnings
    },
    ...(canApplyBrokerBalance && usdBalance ? { balance: Number(usdBalance.amount) } : {}),
    positions: applyActiveLimitSellTargets(classified.positions, activeLimitSellTargets),
    cashStocks: brokerCashHoldings,
    cashCushion: {
      ...(current.cashCushion || { freeCash: 0, holdings: [] }),
      holdings: brokerCashHoldings
    }
  });
  logAppMessage('[Freedom] Active tickers, cash/margin classifications, balance and prices refreshed.');
  renderBoard();
  void guestPortfolioAssignmentRuntime.publishGuestPortfolioSnapshots();
});

// Retain the adapter's provenance alongside the compatibility data-only event.
// Keeping this separate avoids changing existing account-info consumers.
addBrokerEventListener('broker:account-info-snapshot', (snapshot) => {
  if (currentAccountRole !== 'admin') return;
  const current = portfolioStore.getState();
  const accountInfo = current.brokerAccountInfo;
  if (!accountInfo?.loaded) return;
  const positionIntegrityIssues = [
    ...(accountInfo.positionIntegrityIssues || []),
    ...(snapshot.positionIntegrityIssues || [])
  ].filter((finding, index, all) =>
    all.findIndex(item => item.ticker === finding.ticker && item.code === finding.code && item.source === finding.source) === index
  );
  const integrityWarning = 'One or more broker positions have unverified direction or incomplete long-position history; the previous tracked values were retained.';
  const warnings = [
    ...snapshot.warnings,
    ...(positionIntegrityIssues.length ? [integrityWarning] : [])
  ].filter((warning, index, all) => all.indexOf(warning) === index);
  portfolioStore.setState({
    brokerAccountInfo: {
      ...accountInfo,
      provider: snapshot.provider,
      quality: positionIntegrityIssues.length ? 'partial' : snapshot.quality,
      snapshotQuality: snapshot.quality,
      source: snapshot.source,
      receivedAt: snapshot.receivedAt,
      ...(snapshot.observedAt === undefined ? { observedAt: undefined } : { observedAt: snapshot.observedAt }),
      warnings,
      positionIntegrityIssues,
      lastRefreshIssue: undefined,
      status: 'current'
    }
  });
});

addBrokerEventListener('broker:executed-trades-error', () => {
  if (currentAccountRole === 'admin') guestPortfolioAssignmentRuntime.setBrokerTradeHistoryLoaded(false);
});

addBrokerEventListener('broker:executed-trades', (trades) => {
  if (currentAccountRole !== 'admin') return;
  if (!Array.isArray(trades)) return;
  guestPortfolioAssignmentRuntime.setBrokerTradeHistoryLoaded(true);
  const current = portfolioStore.getState();
  // portfolioStore.setState persists synchronously. Reattach local fee allocations
  // BEFORE setting raw broker rows, otherwise this listener overwrites the
  // separately persisted, fee-enriched history before ClosedHistoryDesk handles
  // the same event.
  const savedFeeRows = freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data;
  const tradesWithPersistedFees = preservePersistedBrokerFeeAllocations(
    trades,
    [...savedFeeRows, ...(current.brokerExecutedTrades || [])]
  );
  portfolioStore.setState({ brokerExecutedTrades: tradesWithPersistedFees });
  // Reclassify the account against the newly persisted executions before
  // allowing any guest projection to publish.
  const snapshot = current.brokerAccountInfo;
  if (!snapshot?.loaded || !Array.isArray(snapshot.positions)) return;
  const classified = classifyFreedomPortfolio(
    snapshot,
    current.positions || {},
    current.cashCushion?.holdings || [],
    current.activeTrancheTypes || {},
    Date.now(),
    tradesWithPersistedFees,
    resolveCommissionConfig(TRADERNET_RULES),
    current.activeTrancheMixes || {},
    current.portfolioSettings
  );
  const brokerCashHoldings = classified.cashStocks.map((holding) => {
    const price = getPositiveMarketPrice(holding.currentPrice, holding.price);
    return {
      ...holding,
      // The compatibility projection stores numeric shares/prices even though
      // imported cash-cushion rows may retain numeric strings.
      shares: Number(holding.shares) || 0,
      currentPrice: price ?? (typeof holding.currentPrice === 'number' ? holding.currentPrice : undefined),
      ...(price !== null ? { price } : {})
    };
  });
  const positionIntegrityIssues = classified.positionIntegrityIssues || [];
  const previousWarnings = snapshot.warnings || [];
  const integrityWarning = 'One or more broker positions have unverified direction or incomplete long-position history; the previous tracked values were retained.';
  portfolioStore.setState({
    brokerAccountInfo: {
      ...snapshot,
      snapshotQuality: snapshot.snapshotQuality ?? snapshot.quality ?? 'complete',
      quality: positionIntegrityIssues.length ? 'partial' : snapshot.snapshotQuality ?? snapshot.quality ?? 'complete',
      positionIntegrityIssues,
      warnings: [
        ...previousWarnings.filter(warning => warning !== integrityWarning),
        ...(positionIntegrityIssues.length ? [integrityWarning] : [])
      ]
    },
    positions: applyActiveLimitSellTargets(classified.positions, activeLimitSellTargets),
    cashStocks: brokerCashHoldings,
    cashCushion: {
      ...(current.cashCushion || { freeCash: 0, holdings: [] }),
      holdings: brokerCashHoldings
    }
  });
  void guestPortfolioAssignmentRuntime.publishGuestPortfolioSnapshots();
  renderBoard();
});

addBrokerEventListener('broker:set-active-tranche-type', async (detail) => {
  if (!(await requireAdmin('change active tranche classifications'))) return;
  const operationId = String(detail?.ticker || '').trim();
  const selectedType = detail?.type;
  if (!operationId || (selectedType !== 'cash' && selectedType !== 'margin' && selectedType !== 'mix')) return;

  const current = portfolioStore.getState();
  const activeTrancheTypes = { ...(current.activeTrancheTypes || {}), [operationId]: selectedType };
  const activeTrancheMixes = { ...(current.activeTrancheMixes || {}) };
  const availableTrades = Array.isArray(current.brokerExecutedTrades) ? current.brokerExecutedTrades : undefined;
  const activeTranche = getActiveTranchesFromTrades(availableTrades, current.brokerAccountInfo)
    .find((tranche) => tranche.id === operationId);
  if (selectedType === 'mix') {
    const previousType = getActiveTrancheType(
      current.activeTrancheTypes,
      operationId,
      operationId.split(':')[0]
    );
    const requestedMix = detail.mix || activeTrancheMixes[operationId] ||
      (previousType === 'margin'
        ? { cash: 0, margin: activeTranche?.quantity ?? 0 }
        : { cash: activeTranche?.quantity ?? 0, margin: 0 });
    const quantity = activeTranche?.quantity ??
      (Math.max(0, Number(requestedMix.cash) || 0) + Math.max(0, Number(requestedMix.margin) || 0));
    activeTrancheMixes[operationId] = normalizeActiveTrancheMix(quantity, requestedMix);
  }

  const activeTrancheGuestAssignments = { ...(current.activeTrancheGuestAssignments || {}) };
  const activeTrancheGuestAssignmentDetails = { ...(current.activeTrancheGuestAssignmentDetails || {}) };
  if (activeTranche && getAssignableActiveTrancheCashQuantity(
    selectedType,
    activeTranche.quantity,
    activeTrancheMixes[operationId]
  ) <= 0) {
    delete activeTrancheGuestAssignments[operationId];
    delete activeTrancheGuestAssignmentDetails[operationId];
  }

  const snapshot = current.brokerAccountInfo;
  if (!snapshot?.loaded || !Array.isArray(snapshot.positions)) {
    // setState is the durable commit. Do not issue a second save of the previous
    // closure snapshot if the first write was rejected by browser storage.
    if (!portfolioStore.setState({
      activeTrancheTypes,
      activeTrancheMixes,
      activeTrancheGuestAssignments,
      activeTrancheGuestAssignmentDetails
    })) return;
    pushStateToGist();
    return;
  }
  const executedTrades = Array.isArray(current.brokerExecutedTrades) ? current.brokerExecutedTrades : undefined;
  const classified = classifyFreedomPortfolio(
    snapshot,
    current.positions || {},
    current.cashCushion?.holdings || [],
    activeTrancheTypes,
    Date.now(),
    executedTrades,
    resolveCommissionConfig(TRADERNET_RULES),
    activeTrancheMixes,
    current.portfolioSettings
  );
  const brokerCashHoldings = classified.cashStocks.map((holding) => {
    const price = getPositiveMarketPrice(holding.currentPrice, holding.price);
    return {
      ...holding,
      // The compatibility projection stores numeric shares/prices even though
      // imported cash-cushion rows may retain numeric strings.
      shares: Number(holding.shares) || 0,
      currentPrice: price ?? (typeof holding.currentPrice === 'number' ? holding.currentPrice : undefined),
      ...(price !== null ? { price } : {})
    };
  });
  if (!portfolioStore.setState({
    activeTrancheTypes,
    activeTrancheMixes,
    activeTrancheGuestAssignments,
    activeTrancheGuestAssignmentDetails,
    positions: applyActiveLimitSellTargets(classified.positions, activeLimitSellTargets),
    cashStocks: brokerCashHoldings,
    cashCushion: {
      ...(current.cashCushion || { freeCash: 0, holdings: [] }),
      holdings: brokerCashHoldings
    }
  })) return;
  // The store commit is already durable locally; enqueue only the cloud push.
  pushStateToGist();
  void guestPortfolioAssignmentRuntime.publishGuestPortfolioSnapshots();
  logSafeDiagnostic('info', 'broker-data');
  renderBoard();
});

addBrokerEventListener('broker:active-orders', (orders) => {
  if (currentAccountRole !== 'admin') return;
  if (!Array.isArray(orders)) return;
  activeOrdersRefreshWarned = false;

  // Cache the broker's exact limit price so a slower account/trade refresh
  // cannot replace it with the locally calculated default target.
  const marginQuantities = Object.values(portfolioStore.getState().positions || {}).reduce((quantities, position: any) => {
    const ticker = String(position?.ticker || '').trim().toUpperCase().replace(/\.US$/i, '');
    const shares = Number(position?.shares);
    if (ticker && Number.isFinite(shares) && shares > 0) quantities[ticker] = (quantities[ticker] || 0) + shares;
    return quantities;
  }, {} as Record<string, number>);
  activeLimitSellTargets = getActiveLimitSellTargets(orders, marginQuantities);
  const current = portfolioStore.getState();
  const positions = applyActiveLimitSellTargets(current.positions || {}, activeLimitSellTargets);
  const targetsChanged = Object.entries(positions).some(([ticker, position]) => {
    const previous = current.positions?.[ticker];
    return Number(previous?.pt) !== Number(position.pt);
  });

  if (!targetsChanged) return;
  portfolioStore.setState({ positions });
  saveState(state, pushStateToGist);
  logSafeDiagnostic('info', 'broker-data');
  renderBoard();
});

addBrokerEventListener('broker:active-orders-error', () => {
  if (currentAccountRole !== 'admin' || activeOrdersRefreshWarned) return;
  // Keep the last known targets on failure and avoid repeating a warning on every poll.
  activeOrdersRefreshWarned = true;
  showToast(translateText('Freedom active orders are unavailable — existing position targets are unchanged.'), 'warning');
  logAppMessage(translateText('[Freedom Warning] Active-order refresh failed; existing position targets were left unchanged.'));
});

addBrokerEventListener('broker:account-info-error', (issue) => {
  const current = portfolioStore.getState();
  const previousAccountInfo = current.brokerAccountInfo;
  portfolioStore.setState({
    brokerAccountInfo: {
      ...(previousAccountInfo || {
        loaded: false,
        balances: [],
        positions: [],
        receivedAt: issue?.receivedAt ?? Date.now()
      }),
      status: previousAccountInfo?.loaded ? 'stale' : 'unavailable',
      lastRefreshIssue: issue
    }
  });
  showToast('Freedom account data unavailable — saved portfolio data is being retained.', 'warning');
  if (issue?.quality === 'partial' && issue.warnings.length > 0) {
    logSafeDiagnostic('warn', 'broker-data', issue);
    return;
  }
  logAppMessage('[Freedom Warning] Account refresh failed; retained local data and marked the last broker snapshot stale.');
});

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
    state = portfolioStore.getState();
    saveState(state);
    renderBoard();
  }
});

/** Hydrate a guest from their server-scoped projection, never from the shared portfolio. */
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

const startupCloudWriteGate = createStartupCloudWriteGate();
let activeCloudStateWrite: Promise<boolean> | null = null;
const cloudStatePushCoordinator = createCloudStatePushCoordinator();
// The refresh timer is configured before workspace hydration. Keep every scheduled
// quote/broker/history refresh idle until the authenticated startup pull has settled.
let initialWorkspaceSyncSettled = false;
let performanceSnapshotInFlight = false;
let performanceSnapshotPending = false;

const portfolioEquitySyncRuntime = createPortfolioEquitySyncRuntime({
  subscribe: (listener) => portfolioStore.subscribe((nextStoreState, source) => {
    state = nextStoreState;
    listener(nextStoreState, source);
  }),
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
    portfolioStore.setDerivedState({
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
      } = await import('./src/domain/portfolioPerformanceCapture');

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
            const saved = portfolioStore.setDerivedState({ performanceValuations: next }, true);
            if (saved) {
              state = portfolioStore.getState();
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
  onPerformanceSnapshotChanged: () => { void pushStateToCloud(); },
  isPerformanceSnapshotReady: () => initialWorkspaceSyncSettled
});

function settleInitialWorkspaceSync(): void {
  initialWorkspaceSyncSettled = true;
  portfolioEquitySyncRuntime.flushDeferredPerformanceSnapshot();
}

async function pushStateToCloud(forceImmediate = false, announceProgress = false): Promise<boolean> {
  if (!canWriteCloudState) {
    if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
    gistSyncTimeout = null;
    return false;
  }

  if (!areHeaderCredentialsConfigured()) {
    setCloudStatus('idle', 'ADD SECRET');
    return false;
  }

  if (startupCloudWriteGate.deferWrite()) return false;

  // A cloud checkpoint reads the latest canonical snapshot; it must not commit a
  // timestamp-only PortfolioStore mutation or notify every portfolio subscriber.
  state = portfolioStore.getState();

  const requestSession = currentAccountSessionGuard.capture();
  if (!requestSession) return false;
  const sessionKey = `${requestSession.identity}:${requestSession.generation}`;

  const doPush = async (): Promise<boolean> => {
    const request = cloudStatePushCoordinator.run(sessionKey, async ({ announceProgress: reportProgress }) => {
      // A debounced or coalesced callback may outlive the session that requested
      // it. Never dispatch it into a different authenticated workspace.
      if (!currentAccountSessionGuard.isCurrent(requestSession)) return false;
      state = portfolioStore.getState();

      try {
        const ok = await syncCloudState('push', { announceProgress: reportProgress });
        if (ok) {
          setCloudStatus('synced', 'UPDATED');
          return true;
        }

        setCloudStatus('error', 'FAIL');
        return false;
      } catch (err: unknown) {
        logSafeDiagnostic('warn', 'cloud-sync', err);
        setCloudStatus('error', 'FAIL');
        return false;
      }
    }, announceProgress);
    activeCloudStateWrite = request;
    try {
      return await request;
    } finally {
      if (activeCloudStateWrite === request) activeCloudStateWrite = null;
    }
  };

  if (forceImmediate) {
    if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
    return doPush();
  }

  if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
  gistSyncTimeout = setTimeout(() => { void doPush(); }, 600);
  return true;
}

const pushStateToGist = pushStateToCloud;

async function pullCloudAndRewriteLocal(
  parsedState: Record<string, unknown>,
  replaceLocalState = false,
  cloudAuthoritative = false,
  isCurrentSession: () => boolean = () => true
): Promise<void> {
  if (!isCurrentSession()) return;
  const currentView = state.activeView;
  // A legacy cloud snapshot is migrated against cloud defaults and its own
  // closed trades, never against positions retained only on this device.
  const migrationFallback: Partial<PortfolioState> = cloudAuthoritative
    ? {
      ...createBlankPortfolioState(),
      closedTrades: Array.isArray(parsedState.closedTrades)
        ? parsedState.closedTrades as PortfolioState['closedTrades']
        : []
    }
    : state;
  const compatibleCloudState = migrateLegacyCloudHoldingsToPositions(
    parsedState as unknown as Partial<PortfolioState>,
    migrationFallback
  );
  const mergedState = cloudAuthoritative
    ? {
      ...createBlankPortfolioState(),
      ...compatibleCloudState,
      // These values are intentionally excluded from /api/state. Keep them on
      // their separate device/Closed History storage paths during snapshot adoption.
      gatewaySecret: state.gatewaySecret,
      marginBalance: (state as unknown as Record<string, unknown>).marginBalance,
      brokerExecutedTrades: state.brokerExecutedTrades,
      cashflows: state.cashflows,
      closedHistory: state.closedHistory
    }
    : { ...state, ...compatibleCloudState };
  // Older encrypted cloud records may contain provider keys. Keep this device's
  // values instead; credentials are not shared portfolio state.
  const currentDeviceCredentials = portfolioStore.getState();
  mergedState.apiKeys = currentDeviceCredentials.apiKeys;
  mergedState.gatewaySecret = currentDeviceCredentials.gatewaySecret;

  if (currentAccountRole === 'guest') {
    mergedState.activeView = 'CASH_CUSHION';
  } else if (!cloudAuthoritative && !parsedState?.activeView && currentView) {
    mergedState.activeView = currentView;
  }
  if (!isCurrentSession()) return;
  const applied = replaceLocalState
    ? portfolioStore.replaceFromConfirmedCloudPull(mergedState)
    : cloudAuthoritative
      ? await portfolioStore.replaceFromAuthoritativeCloudSnapshotWithRecovery(mergedState, isCurrentSession)
      : portfolioStore.importState(mergedState);
  if (!isCurrentSession()) return;
  if (!applied) {
    const message = replaceLocalState
      ? 'Cloud snapshot could not be applied to this device. The local portfolio was preserved.'
      : cloudAuthoritative
        ? 'Cloud snapshot could not be applied to this device. The local portfolio was preserved.'
        : 'Cloud portfolio could not be merged because its transaction journal conflicts with this device. The local state was preserved.';
    throw new Error(translateText(message, getAppLanguage()));
  }
  state = portfolioStore.getState();
  switchView(state.activeView);
  console.info("[Sync]: Cloud state ingested successfully.");
  emitUiEvent('app:scroll-workspace');
}

function flushDeferredStartupCloudWrite(): void {
  launchBackgroundTask(
    async () => {
      const saved = await pushStateToCloud();
      if (!saved) console.warn('[Startup Cloud Sync]: Pending cloud write was not confirmed; retry from the KV status control.');
    },
    (error) => logSafeDiagnostic('warn', 'cloud-sync', error)
  );
}

function releaseStartupCloudWrites(): void {
  if (startupCloudWriteGate.releaseAfterAcceptedStartupPull()) flushDeferredStartupCloudWrite();
}

async function syncCloudState(mode = 'push', pullOptions: { protectLocalEditsDuringPull?: boolean; replaceLocalState?: boolean; announceProgress?: boolean; cloudAuthoritative?: boolean; skipUnchangedSnapshotOnStartup?: boolean; onSnapshotApplied?: () => void } = {}) {
  const operationStartedAt = Date.now();
  if (currentAccountRole === 'guest') {
    if (mode === 'pull') return pullGuestPortfolioSnapshot();
    return false;
  }
  const confirmedReplacement = mode === 'pull' && pullOptions.replaceLocalState === true;
  const requestSession = currentAccountSessionGuard.capture();
  const wasStartupSuppressed = confirmedReplacement
    ? startupCloudWriteGate.beginConfirmedReplacement()
    : false;
  const finishConfirmedReplacement = (succeeded: boolean): void => {
    const disposition = startupCloudWriteGate.finishConfirmedReplacement(succeeded, wasStartupSuppressed);
    if (disposition === 'flush') flushDeferredStartupCloudWrite();
  };
  if (confirmedReplacement) {
    // Cancel a debounced pre-pull checkpoint and prevent store subscribers from
    // queuing another one while the user-confirmed cloud snapshot is applied.
    const hadDebouncedCloudWrite = gistSyncTimeout !== null;
    if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
    gistSyncTimeout = null;
    if (hadDebouncedCloudWrite) startupCloudWriteGate.deferWrite();
    if (activeCloudStateWrite) await activeCloudStateWrite;
    if (!requestSession || !currentAccountSessionGuard.isCurrent(requestSession)) return false;
  }
  let succeeded: boolean;
  try {
    succeeded = await syncCloudStateService(mode, {
      state,
    getState: () => portfolioStore.getState(),
    isCurrentSession: () => requestSession !== null && currentAccountSessionGuard.isCurrent(requestSession),
    allowCloudWrites: canWriteCloudState,
    protectLocalEditsDuringPull: pullOptions.protectLocalEditsDuringPull === true,
    replaceLocalState: pullOptions.replaceLocalState === true,
    cloudAuthoritative: pullOptions.cloudAuthoritative !== false,
    onLocalChangesPreserved: () => { startupCloudWriteGate.deferWrite(); },
    onSnapshotApplied: pullOptions.onSnapshotApplied ? () => {
      privacySafeOperationalMetrics.record('cloud-sync-snapshot', 'success', Date.now() - operationStartedAt);
      pullOptions.onSnapshotApplied?.();
    } : undefined,
    pullCloudAndRewriteLocal,
    applyAutoReconciledState: async (parsedState, cloudAuthoritative = false) => {
      // A validated newer cloud revision replaces local financial state without
      // merging journals. Normal background merges retain their existing path.
      const migrationFallback: Partial<PortfolioState> = cloudAuthoritative
        ? {
          ...createBlankPortfolioState(),
          closedTrades: Array.isArray(parsedState.closedTrades)
            ? parsedState.closedTrades as PortfolioState['closedTrades']
            : []
        }
        : state;
      const compatibleCloudState = migrateLegacyCloudHoldingsToPositions(
        parsedState as unknown as Partial<PortfolioState>,
        migrationFallback
      );
      const mergedState = cloudAuthoritative
        ? {
          ...createBlankPortfolioState(),
          ...compatibleCloudState,
          // These values are intentionally excluded from /api/state. Keep them on
          // their separate device/Closed History storage paths during snapshot adoption.
          gatewaySecret: state.gatewaySecret,
          marginBalance: (state as unknown as Record<string, unknown>).marginBalance,
          brokerExecutedTrades: state.brokerExecutedTrades,
          cashflows: state.cashflows,
          closedHistory: state.closedHistory
        }
        : { ...state, ...compatibleCloudState };
      const applied = cloudAuthoritative
        ? await portfolioStore.replaceFromAuthoritativeCloudSnapshotWithRecovery(
          mergedState,
          () => requestSession !== null && currentAccountSessionGuard.isCurrent(requestSession)
        )
        : portfolioStore.importState(loadSavedState(mergedState));
      if (!applied) return false;
      state = portfolioStore.getState();
      return true;
    },
    showToast: (msg: string, type?: string) => showToast(msg, type as any),
    logAppMessage,
    onPushStart: () => {
      if (pullOptions.announceProgress !== true) return;
      setCloudStatus('syncing', 'WRITING...');
      setCloudSyncStatus({ text: 'Cloud sync in progress', status: 'syncing' });
    },
    onStatusChange: (status) => {
      // A quiet checkpoint can finish while an explicit Manual Sync owns the
      // shared indicator. Do not let that background success clear its progress.
      if (!shouldApplyCloudSyncStatusOutcome(
        status,
        getCloudSyncStatus().status,
        pullOptions.announceProgress === true
      )) return;
      const synced = status === 'synced';
      const conflict = status === 'conflict';
      setCloudStatus(synced ? 'synced' : 'error', synced ? 'READY' : conflict ? 'CONFLICT' : 'UNAVAILABLE');
      setCloudSyncStatus(synced
        ? { text: 'Synced', status: 'synced', lastSyncedAt: Date.now() }
        : conflict
          ? { text: 'Cloud sync conflict — recovery required', status: 'conflict' }
          : { text: 'Sync failed', status: 'error' });
      privacySafeOperationalMetrics.record('cloud-sync', synced ? 'success' : conflict ? 'conflict' : 'error', Date.now() - operationStartedAt);
    }
    });
  } catch (error) {
    if (confirmedReplacement && requestSession && currentAccountSessionGuard.isCurrent(requestSession)) {
      finishConfirmedReplacement(false);
    }
    throw error;
  }
  if (confirmedReplacement) {
    // A session transition owns the gate now; never release another account's
    // startup suppression from a request belonging to the previous session.
    if (!requestSession || !currentAccountSessionGuard.isCurrent(requestSession)) return false;
    finishConfirmedReplacement(succeeded);
  } else if (mode === 'pull' && succeeded && currentAccountRole === 'admin') {
    // A normal accepted startup pull may release writes deferred during hydration.
    releaseStartupCloudWrites();
  }
  return succeeded;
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
    resetStore: (now) => { portfolioStore.resetToBlankState(now, false); state = portfolioStore.getState(); return state; },
    saveLocalSnapshot: (resetState) => savePortfolioSnapshot(resetState, { brokerExecutedTrades: [], cashflows: [] }, { deviceActiveView: 'COMBINED' }),
    getPreviousDeviceActiveView: () => { try { return localStorage.getItem('portfolio_active_view'); } catch { return null; } },
    restoreDeviceActiveView: (previousView) => { try { if (previousView === null) localStorage.removeItem('portfolio_active_view'); else localStorage.setItem('portfolio_active_view', previousView); } catch (error) { logSafeDiagnostic('error', 'browser-storage', error); } },
    restorePreviousState: (previousState) => { portfolioStore.restoreInMemorySnapshot(previousState); state = portfolioStore.getState(); },
    queueCloudSnapshotPush: () => pushStateToGist(true, true),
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

function saveBrokerRuleInputs(values: import('./src/components/SettingsDesk').BrokerRulesFormValues) {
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
    saveState(state, pushStateToGist);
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
    saveState(state, pushStateToGist);
  }
  verifyTradernetRulesOnload();
  renderBoard();
}

function verifyTradernetRulesOnload() {
  // Do not serialize account-specific margin assumptions or rollover settings to the console.
  logSafeDiagnostic('info', 'broker-data');
}

function applyOvernightRollover(): boolean {
  const now = new Date();
  if (!Number.isFinite(Number(state.lastRolloverTimestamp)) || Number(state.lastRolloverTimestamp) <= 0) {
    const initialized = portfolioStore.setLastRolloverTimestamp(getLatestRolloverTimestamp(now, TRADERNET_RULES.rolloverHour, TRADERNET_RULES.rolloverMinute, TRADERNET_RULES.rolloverTimeZone));
    if (initialized) saveState(state, pushStateToGist);
    return initialized;
  }

  let elapsedCycles = 0;
  const lastRolloverTimestamp = Number(state.lastRolloverTimestamp);
  const last = getZonedDateParts(new Date(lastRolloverTimestamp), TRADERNET_RULES.rolloverTimeZone);
  let rolloverDate = { year: last.year, month: last.month, day: last.day };
  let cursor = getRolloverTimestampForLocalDate(rolloverDate.year, rolloverDate.month, rolloverDate.day, TRADERNET_RULES.rolloverHour, TRADERNET_RULES.rolloverMinute, TRADERNET_RULES.rolloverTimeZone);
  if (cursor <= lastRolloverTimestamp) {
    rolloverDate = shiftCalendarDate(rolloverDate.year, rolloverDate.month, rolloverDate.day, 1);
    cursor = getRolloverTimestampForLocalDate(rolloverDate.year, rolloverDate.month, rolloverDate.day, TRADERNET_RULES.rolloverHour, TRADERNET_RULES.rolloverMinute, TRADERNET_RULES.rolloverTimeZone);
  }
  while (cursor <= now.getTime()) {
    elapsedCycles++;
    rolloverDate = shiftCalendarDate(rolloverDate.year, rolloverDate.month, rolloverDate.day, 1);
    cursor = getRolloverTimestampForLocalDate(rolloverDate.year, rolloverDate.month, rolloverDate.day, TRADERNET_RULES.rolloverHour, TRADERNET_RULES.rolloverMinute, TRADERNET_RULES.rolloverTimeZone);
  }

  if (elapsedCycles > 0 && Math.abs(state.balance) > 0) {
    const currentDebt = Math.abs(state.balance);
    const compoundedDebt = calculateProjectedDebt(currentDebt, getDailyRate(), elapsedCycles);
    const interestAccrued = calculateMarginInterest(currentDebt, getDailyRate(), elapsedCycles);

    const tickers = Object.keys(state.positions);
    const totalInvested = getTotalPortfolioInvested(state);
    const recordAsRealized = tickers.length === 0 || totalInvested === 0;

    if (!portfolioStore.applyRollover(compoundedDebt, interestAccrued, now.getTime(), recordAsRealized)) return false;
    const msg = `Applied ${elapsedCycles} rollover cycle${elapsedCycles > 1 ? 's' : ''}: accrued interest $${interestAccrued.toFixed(2)}, new margin debt $${compoundedDebt.toFixed(2)}.`;
    addToast(msg, 'info');
  } else if (elapsedCycles > 0) {
    if (!portfolioStore.setLastRolloverTimestamp(now.getTime())) return false;
    saveState(state, pushStateToGist);
  }
  return true;
}

function setActiveView(view: string) {
  const normalizedView = view === 'BALANCE' ? 'CASH_CUSHION' : (view || 'COMBINED');
  // Desk selection is a per-browser preference. The store persists it locally;
  // a tab switch should not POST the entire shared portfolio to KV.
  portfolioStore.setActiveView(normalizedView);
  state = portfolioStore.getState();
  renderBoard();
}

const switchView = setActiveView;

function updateCombinedBreakeven() {
  const setText = (status: string) => setBreakevenText('Post-sale floor: ' + status);

  const tickers = Object.keys(state.positions);
  if (tickers.length === 0 || !tickers.some((ticker) => Number(state.positions[ticker]?.shares) > 0)) {
    setText(translateText('No active trades', getAppLanguage()));
    return;
  }

  const netSaleProceeds = getPortfolioNetSaleProceeds(state, TRADERNET_RULES, getPortfolioProjectionTickers(state));
  const result = netSaleProceeds === null
    ? { status: 'unavailable' as const }
    : calculatePostSaleBalanceFloorHorizon({
      signedBalance: isValidSignedAccountBalance(state.balance)
        ? Number(state.balance)
        : Number.NaN,
      freeCash: (() => {
        const rawFreeCash = state.cashCushion?.freeCash === undefined
          ? state.cashBalance
          : state.cashCushion.freeCash;
        return isValidFreeCashInput(rawFreeCash) ? Number(rawFreeCash ?? 0) : Number.NaN;
      })(),
      netSaleProceeds,
      minimumRemainingBalanceUsd: state.portfolioSettings?.breakevenMinimumRemainingBalanceUsd ??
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
  renderBoardUI(state, {
    rules: TRADERNET_RULES,
    onRenderAnalystConsensus: renderBoardAnalystConsensus,
    onUpdateCombinedBreakeven: updateCombinedBreakeven,
    lastDeskView: lastRenderedDeskView,
    onUpdateLastDeskView: (view: string) => { lastRenderedDeskView = view; }
  });

}

async function fetchBoardAnalystTarget(ticker: string, force = false) {
  if (!ticker) return null;
  const cleanTicker = ticker.trim().toUpperCase();

  try {
    const data = await fetchYahooDeepStockData(cleanTicker, force);
    const t = data?.analystTargets;
    const targetPrice = t?.median || t?.mean || t?.high;

    if (typeof targetPrice === "number" && Number.isFinite(targetPrice) && targetPrice > 0) {
      return {
        targetPrice,
        provider: "Yahoo",
        source: "Yahoo",
        targetMean: t.mean,
        targetHigh: t.high,
        targetLow: t.low,
        numberOfAnalysts: t.numberOfAnalysts || 0,
        consensus: t.consensusRecommendation || null,
        valuation: data.valuation,
        calendar: data.calendar,
        profile: data.profile
      };
    }
  } catch (err: unknown) {
    logSafeDiagnostic('warn', 'market-data', err);
  }

  throw new Error(`Analyst price target unavailable via proxy for ${cleanTicker}.`);
}

function renderBoardAnalystConsensus(ticker: string, force = false) {
  const publish = (
    text: string,
    title = '',
    className = 'hidden',
    presentation?: {
      label?: string;
      value?: string;
      upsideText?: string;
      upsidePercent?: number;
      upsideTone?: 'positive' | 'negative' | 'neutral';
      analystCount?: number;
    }
  ) => setAnalystConsensus({ text, title, className, ...presentation });
  const hideConsensus = () => publish('');
  const analystTargetLabel = translateText('Analyst target', getAppLanguage());
  if (!ticker || !state.positions[ticker]) {
    hideConsensus();
    return;
  }

  const now = Date.now();
  const snapshot = boardAnalystSnapshots.get(ticker);
  const error = boardAnalystErrors.get(ticker);
  const currentPrice = Number(state.positions[ticker].currentPrice);

  if (!force && snapshot && now - snapshot.fetchedAt < BOARD_ANALYST_CACHE_TTL_MS) {
    const upside = calculateTargetUpsidePercent(snapshot.targetPrice, currentPrice);
    const analystCount = typeof snapshot.numberOfAnalysts === 'number' &&
      Number.isFinite(snapshot.numberOfAnalysts) && snapshot.numberOfAnalysts > 0
      ? snapshot.numberOfAnalysts
      : undefined;
    const targetLabel = `${analystTargetLabel} · ${snapshot.source}`;
    if (upside !== undefined) {
      const upsideText = upside > 0
        ? `+${upside.toFixed(1)}% ${translateText('upside to target', getAppLanguage())}`
        : upside < 0
          ? `${Math.abs(upside).toFixed(1)}% ${translateText('below current price', getAppLanguage())}`
          : translateText('At current price', getAppLanguage());
      const color = upside > 0
        ? 'border-emerald-800 bg-emerald-950/40 text-emerald-300'
        : upside < 0
          ? 'border-rose-800 bg-rose-950/40 text-rose-300'
          : 'border-slate-700 bg-slate-900 text-slate-300';
      publish(
        `${targetLabel} · ${formatUSD(snapshot.targetPrice)} · ${upsideText}`,
        `${snapshot.source} analyst target ${formatUSD(snapshot.targetPrice)}; ${upsideText} from current price ${formatUSD(currentPrice)}.`,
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
        `${targetLabel} · ${formatUSD(snapshot.targetPrice)} · ${translateText('Current price unavailable', getAppLanguage())}`,
        `${snapshot.source} analyst target ${formatUSD(snapshot.targetPrice)}. Current price is unavailable for comparison.`,
        'rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10px] font-semibold text-slate-300',
        {
          label: targetLabel,
          value: formatUSD(snapshot.targetPrice),
          upsideText: translateText('Current price unavailable', getAppLanguage()),
          upsideTone: 'neutral',
          ...(analystCount !== undefined ? { analystCount } : {})
        }
      );
    }
    return;
  }

  if (!force && error && now - error.failedAt < BOARD_ANALYST_RETRY_MS) {
    publish('Analyst target unavailable', error.message, 'rounded border border-amber-800 bg-amber-950/30 px-2.5 py-1 text-[10px] font-semibold text-amber-300');
    return;
  }

  if (initialQuoteRefreshPending && !snapshot) {
    publish('Loading analyst target…', 'Waiting for the initial batch quote refresh.', 'rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10px] font-semibold text-slate-400');
    return;
  }

  if (boardAnalystRequests.has(ticker)) {
    return;
  }

  publish('Checking analyst target…', '', 'rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10px] font-semibold text-slate-400');

  const request = fetchBoardAnalystTarget(ticker, force).then(result => {
    boardAnalystSnapshots.set(ticker, { ...result, fetchedAt: Date.now() });
    boardAnalystErrors.delete(ticker);
  }).catch(requestError => {
    const message = requestError instanceof Error ? requestError.message : String(requestError);
    boardAnalystErrors.set(ticker, { failedAt: Date.now(), message });
  }).finally(() => {
    boardAnalystRequests.delete(ticker);
    if (isCurrentMarketInsightsTicker(portfolioStore.getState(), ticker)) renderBoardAnalystConsensus(ticker);
  });
  boardAnalystRequests.set(ticker, request);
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
    current.cashCushion?.holdings?.some((holding: any) => holding.ticker.trim().toUpperCase() === symbol) ||
    current.cashStocks?.some((holding: any) => holding.ticker.trim().toUpperCase() === symbol) ||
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

let lastFreedomLoginBlockedToastAt = 0;

function reportFreedomLoginBlocked(message?: string): void {
  const now = Date.now();
  logSafeDiagnostic('warn', 'broker-stream', message);
  // Account and quote streams can fail together; show one actionable notice.
  if (now - lastFreedomLoginBlockedToastAt < 30_000) return;
  lastFreedomLoginBlockedToastAt = now;
  const notice = message || 'TradeNet login is blocked. Use broker password recovery or contact broker support; automatic stream retries are paused until the provider retry window ends.';
  showToast(translateText(notice, getAppLanguage()), 'error');
}

let freedomAccountStreamRuntimePromise: Promise<FreedomAccountStreamRuntime> | null = null;

function getFreedomAccountStreamRuntime(): Promise<FreedomAccountStreamRuntime> {
  if (!freedomAccountStreamRuntimePromise) {
    freedomAccountStreamRuntimePromise = import('./src/services/freedomAccountStreamAppRuntime')
      .then(({ createFreedomAccountStreamAppRuntime }) => createFreedomAccountStreamAppRuntime({
        createTicket: async () => {
          const result = await createFreedomAccountStreamTicket();
          return { ticket: result.ticket };
        },
        buildSocketUrl: buildFreedomAccountStreamSocketUrl,
        getCurrentSessionKey: () => currentAccountRole && currentAccountId
          ? `${currentAccountRole}:${currentAccountId}`
          : '',
        isAdmin: () => currentAccountRole === 'admin',
        loadSavedBrokerExecutions: () => freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data,
        getCurrentBrokerExecutions: () => portfolioStore.getState().brokerExecutedTrades || [],
        onStatus: (status, message) => {
          if (status === 'connected') {
            logAppMessage('[System]: Live TradeNet portfolio and orders streams connected.');
          } else if (status === 'reconnecting') {
            logSafeDiagnostic('warn', 'broker-stream', message);
          } else if (status === 'blocked') {
            reportFreedomLoginBlocked(message);
          }
        }
      })).catch((error) => {
        freedomAccountStreamRuntimePromise = null;
        throw error;
      });
  }
  return freedomAccountStreamRuntimePromise;
}

function stopFreedomAccountStreamRuntime(): void {
  if (freedomAccountStreamRuntimePromise) {
    void freedomAccountStreamRuntimePromise.then((runtime) => runtime.stop()).catch(() => undefined);
  }
}

let freedomQuoteStreamRuntimePromise: Promise<FreedomQuoteStreamRuntime> | null = null;

function getFreedomQuoteStreamRuntime(): Promise<FreedomQuoteStreamRuntime> {
  if (!freedomQuoteStreamRuntimePromise) {
    freedomQuoteStreamRuntimePromise = import('./src/services/freedomQuoteStreamAppRuntime')
      .then(({ createFreedomQuoteStreamAppRuntime }) => {
        const runtime = createFreedomQuoteStreamAppRuntime({
          createTicket: async (tickers) => {
            const result = await createFreedomQuoteStreamTicket(tickers);
            return { ticket: result.ticket };
          },
          buildSocketUrl: buildFreedomQuoteStreamSocketUrl,
          getCurrentSessionKey: () => currentAccountRole && currentAccountId
            ? `${currentAccountRole}:${currentAccountId}`
            : '',
          nextRequestSequence: nextLiveQuoteRequestSequence,
          recordQuote: (ticker, price, source, updatedAt, details, requestStartedAt) =>
            recordTrackedPrice(ticker, price, source, updatedAt, details as QuoteDetails, requestStartedAt),
          renderAfterUpdate: () => {
            state = portfolioStore.getState();
            renderBoard();
          },
          onStatus: (status, message) => {
            setFreedomQuoteStreamStatus(status, message);
            if (status === 'connected') {
              logAppMessage('[System]: Live TradeNet quote stream connected.');
            } else if (status === 'reconnecting') {
              logSafeDiagnostic('warn', 'broker-stream', message);
            } else if (status === 'blocked') {
              reportFreedomLoginBlocked(message);
            }
          }
        });
        return runtime;
      }).catch((error) => {
        freedomQuoteStreamRuntimePromise = null;
        throw error;
      });
  }
  return freedomQuoteStreamRuntimePromise;
}

function stopFreedomQuoteStreamRuntime(): void {
  if (freedomQuoteStreamRuntimePromise) {
    void freedomQuoteStreamRuntimePromise.then((runtime) => runtime.stop()).catch(() => undefined);
  }
}



/**
 * Start the private account stream for the currently authenticated administrator.
 * Broker startup calls this before attempting the one-shot account/trade/order
 * reads, allowing the persistent stream to satisfy those initial snapshots.
 */
export async function startFreedomAccountStreamForSession(sessionKey: string): Promise<boolean> {
  const currentSessionKey = () => currentAccountRole && currentAccountId
    ? `${currentAccountRole}:${currentAccountId}`
    : '';
  if (currentAccountRole !== 'admin' || !sessionKey.startsWith('admin:') ||
      currentSessionKey() !== sessionKey) {
    return false;
  }

  const runtime = await getFreedomAccountStreamRuntime();
  if (currentAccountRole !== 'admin' || currentSessionKey() !== sessionKey) return false;
  return runtime.start(sessionKey);
}

const liveQuoteRefreshCoordinator = createQuoteRefreshCoordinator(performRefreshAllLivePrices);

/** Coalesce routine polling while reserving a fresh follow-up for explicit triggers. */
function refreshAllLivePrices(force = false): Promise<boolean> {
  return liveQuoteRefreshCoordinator.refresh(force);
}

async function performRefreshAllLivePrices(force = false): Promise<boolean> {
  const current = portfolioStore.getState();
  const cashHoldings = current.cashCushion && current.cashCushion.holdings;
  const tickersArray = currentAccountRole === 'guest'
    ? Array.from(new Set((current.guestPortfolioSnapshot?.tranches || []).map((tranche) => tranche.ticker)))
    : currentAccountRole === 'admin'
      ? Array.from(new Set<string>([
        ...Object.keys(current.positions || {}),
        ...(cashHoldings || []).map((holding: any) => holding.ticker),
        ...(current.cashStocks || []).map((holding: any) => holding.ticker)
      ]))
      : [];
  const accountStreamSessionKey = currentAccountRole && currentAccountId
    ? currentAccountRole + ':' + currentAccountId
    : '';
  if (currentAccountRole === 'admin' && accountStreamSessionKey) {
    // Persistent sockets are best-effort background transports. Do not make
    // first-render readiness wait for a WebSocket ready frame; REST snapshots
    // remain the bounded source for initial portfolio/quote data.
    launchBackgroundTask(
      () => startFreedomAccountStreamForSession(accountStreamSessionKey),
      (streamError) => {
        logSafeDiagnostic('warn', 'broker-stream', streamError);
      }
    );
  } else {
    stopFreedomAccountStreamRuntime();
  }

  if (tickersArray.length === 0) {
    stopFreedomQuoteStreamRuntime();
    return true;
  }

  const sessionKey = currentAccountRole && currentAccountId
    ? currentAccountRole + ':' + currentAccountId
    : '';
  if (!sessionKey) {
    stopFreedomQuoteStreamRuntime();
    return true;
  }

  try {
    const quoteStreamRuntime = await getFreedomQuoteStreamRuntime();
    const currentSessionKey = currentAccountRole && currentAccountId
      ? currentAccountRole + ':' + currentAccountId
      : '';
    if (currentSessionKey !== sessionKey) {
      quoteStreamRuntime.stop();
      return true;
    }


    // Re-enter the idempotent start path on every quote refresh so changed
    // ticker sets are reconciled even while the browser socket answers pings.
    // A PONG proves transport liveness, not fresh q data for every symbol.
    // The bounded REST snapshot below remains the per-symbol freshness backstop.
    launchBackgroundTask(
      () => quoteStreamRuntime.start(tickersArray, sessionKey),
      (streamError) => logSafeDiagnostic('warn', 'broker-stream', streamError)
    );

    // If q is not confirmed connected (including provider login lockout), REST
    // is the active quote transport and must be eligible on every selected
    // 15s/30s/60s quote cycle. Keep the longer catch-up guard only while q is healthy.
    const successTtlMs = quoteStreamRuntime.isConnected()
      ? QUOTE_SNAPSHOT_SUCCESS_TTL_MS
      : QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS;
    const refreshResult = await refreshTrackedQuotes(
      tickersArray,
      Date.now(),
      recordTrackedPrice,
      force,
      sessionKey,
      Date.now,
      successTtlMs
    );
    if (refreshResult.skipped) return true;
    if (refreshResult.updatedCount > 0) {
      state = portfolioStore.getState();
      saveState(state);
      renderBoard();
      logSafeDiagnostic('info', 'market-data');
      return true;
    }
    logAppMessage('[Warning]: The market quote snapshot returned no usable prices; the last-known-good ticker prices are retained.');
    return false;
  } catch (err: any) {
    logSafeDiagnostic('error', 'market-data', err);
    logAppMessage('[Error]: Market quote snapshot failed.');
    return false;
  }
}

function refreshAllLivePricesAfterCurrent(force = false): Promise<boolean> {
  return liveQuoteRefreshCoordinator.refreshAfterCurrent(force);
}

async function refreshSupplementalPortfolioData(): Promise<boolean> {
  if (document.hidden) return false;

  if (currentAccountRole === 'admin') {
    const sessionKey = currentAccountId ? `admin:${currentAccountId}` : '';
    if (!sessionKey) return false;

    try {
      const accountStreamRuntime = await getFreedomAccountStreamRuntime();
      if (currentAccountRole + ':' + currentAccountId !== sessionKey) return false;
      launchBackgroundTask(
        () => accountStreamRuntime.start(sessionKey),
        (streamError) => logSafeDiagnostic('warn', 'broker-stream', streamError)
      );
    } catch (streamError) {
      logSafeDiagnostic('warn', 'broker-stream', streamError);
    }

    // Keep the signed API-key REST backups active whenever the account stream is
    // not healthy (including a provider login lockout). These read endpoints do
    // not use the browser SID session, so they can still preserve fresh account,
    // trade and order snapshots while socket ticket retries wait for Retry-After.
    const refreshMode = resolveFreedomAccountRefreshMode(sessionKey);
    if (refreshMode === 'recover') clearFreedomTradeNetStreamSnapshotCache();
    if (refreshMode === 'recover' || refreshMode === 'fallback' || refreshMode === 'probe') {
      let succeeded: boolean;
      try {
        const results = await refreshBrokerSnapshotsInPriorityOrder({
          accountInfo: () => portfolioBrokerRefreshRuntime.refreshAccountInfo(),
          activeOrders: () => portfolioBrokerRefreshRuntime.refreshActiveOrders(),
          executionHistory: () => portfolioBrokerRefreshRuntime.refreshExecutedTrades('background')
        });
        succeeded = results.every(Boolean);
      } catch (error) {
        if (refreshMode === 'probe') {
          recordFreedomAccountRestProbeResult(sessionKey, false);
        }
        throw error;
      }
      if (refreshMode === 'probe') {
        // A quiet but still-connected socket is not declared dead. Periodic
        // authenticated REST verification catches missed account/order changes
        // while revision guards keep an in-flight probe from overwriting newer pushes.
        recordFreedomAccountRestProbeResult(sessionKey, succeeded);
      }
      return succeeded;
    }
    return true;
  }

  if (currentAccountRole === 'guest') {
    // Refresh only the authenticated guest's assigned holdings and LOTS ledger.
    // Wait for an older quote batch before fetching prices for the latest assignment set.
    if (guestCloudRefreshInFlight) {
      const existingResult = await guestCloudRefreshInFlight;
      return existingResult !== false;
    }
    const request = pullGuestPortfolioSnapshot()
      .then(() => refreshAllLivePricesAfterCurrent(true))
      .then((result) => result !== false)
      .catch((error) => {
        logSafeDiagnostic('warn', 'cloud-sync', error);
        logAppMessage('[Guest Auto Update Warning]: Assigned holdings and LOTS history were not refreshed.');
        return false;
      })
      .finally(() => {
        if (guestCloudRefreshInFlight === request) guestCloudRefreshInFlight = null;
      });
    guestCloudRefreshInFlight = request;
    return await request;
  }

  return false;
}

/**
 * Merge local/admin store history with the separately encrypted cloud history
 * before writing. A first sync on a new device must never replace a populated
 * cloud ledger with an empty local snapshot.
 */
async function performAdminClosedHistorySync(mode: TradesHistorySyncMode, source: TradesHistorySyncSource, forceRefresh = false): Promise<boolean> {
  const accountId = currentAccountId || '';
  const session = currentAccountSessionGuard.capture();
  const isCurrentSession = () =>
    currentAccountRole === 'admin' &&
    Boolean(accountId) &&
    session !== null &&
    currentAccountSessionGuard.isCurrent(session);
  if (!isCurrentSession()) return false;

  try {
    // Pull the remote history first; never let an empty/new device overwrite a
    // populated Closed History record before local and broker data are merged.
    const cloudHistory = await pullCloudHistory(undefined, {
      isCurrentSession,
      onEncryptionMigrationFailure: (error) => {
        if (!isCurrentSession()) return;
        logSafeDiagnostic('warn', 'closed-history', error);
        emitBrokerEvent('broker:closed-history-encryption-migration-failed');
      }
    });
    if (!isCurrentSession()) return false;
    const savedAtStart = loadSavedHistory();
    const currentAtStart = portfolioStore.getState();
    const cloudExecutions = freedomBrokerAdapter.normalizeExecutions(cloudHistory?.brokerExecutedTrades || [], { source: 'cache' }).data;
    const savedExecutions = freedomBrokerAdapter.normalizeExecutions(savedAtStart.brokerExecutedTrades, { source: 'cache' }).data;
    const currentExecutions = freedomBrokerAdapter.normalizeExecutions(currentAtStart.brokerExecutedTrades || [], { source: 'cache' }).data;
    // Keep device-only rows, but let duplicate stable IDs from authenticated
    // cloud history override local sidecar copies during startup reconciliation.
    const baselineExecutions = mergeBrokerExecutionHistory(
      mergeBrokerExecutionHistory(savedExecutions, currentExecutions),
      cloudExecutions
    );
    const executionsWithFees = preservePersistedBrokerFeeAllocations(
      baselineExecutions,
      [...savedExecutions, ...currentExecutions, ...cloudExecutions]
    );
    const priorCashflows = mergeFreedomCashflowRows(
      mergeFreedomCashflowRows(
        normalizeSavedFreedomCashflows(savedAtStart.cashflows),
        normalizeSavedFreedomCashflows(currentAtStart.cashflows || [])
      ),
      normalizeSavedFreedomCashflows(cloudHistory?.cashflows || [])
    );
    const hasCashflowBaseline = hasFreedomCashflowHistoryBaseline(accountId);
    const latestTradeCheckpoint = getLatestClosedTradeCheckpoint(
      executionsWithFees,
      currentAtStart.closedTrades || []
    ) || 'no-trades';
    const previousTradeCheckpoint = getFreedomCashflowTradeCheckpoint(accountId);
    // A forced history refresh intentionally omits the incremental cursor.
    // This supports a complete cashflow backfill when an older baseline may
    // have missed historical rows; the existing ID-based merge preserves
    // accepted rows while adding or refreshing provider evidence.
    const latestCashflowDate = hasCashflowBaseline && !forceRefresh
      ? getFreedomCashflowRefreshStartDate(priorCashflows) ||
      getLatestClosedTradeDate(executionsWithFees, currentAtStart.closedTrades || [])
      : undefined;

    // Scheduled and manual refreshes retain their 60-second/provider-refresh
    // contract. Trades mount skips the provider call only when its complete
    // baseline already includes the same latest closed-trade fingerprint.
    // Local recalculation reuses the last accepted cashflow observations.
    const shouldFetchCashflows = mode === 'refresh' && (
      forceRefresh ||
      source !== 'trades-desk' ||
      !hasCashflowBaseline ||
      latestTradeCheckpoint !== previousTradeCheckpoint
    );
    let fetchedCashflows = priorCashflows;
    if (shouldFetchCashflows) {
      // Bypass the brief quote-side cache: refreshes use a full baseline once,
      // then an overlapping incremental window.
      clearFreedomCashflowCache();
      const cashflowResponse = await freedomBrokerAdapter.fetchCashflows(latestCashflowDate);
      if (!isCurrentSession()) return false;
      fetchedCashflows = freedomBrokerAdapter.normalizeCashflows(cashflowResponse).data;
    }

    // Broker executions may have completed while the cashflow request was in
    // flight. Re-read the canonical store and sidecar before calculating fees.
    const current = portfolioStore.getState();
    const saved = loadSavedHistory();
    const latestSavedExecutions = freedomBrokerAdapter.normalizeExecutions(saved.brokerExecutedTrades, { source: 'cache' }).data;
    const latestCurrentExecutions = freedomBrokerAdapter.normalizeExecutions(current.brokerExecutedTrades || [], { source: 'cache' }).data;
    const mergedExecutions = preservePersistedBrokerFeeAllocations(
      mergeBrokerExecutionHistory(
        mergeBrokerExecutionHistory(latestSavedExecutions, latestCurrentExecutions),
        cloudExecutions
      ),
      [...latestSavedExecutions, ...latestCurrentExecutions, ...cloudExecutions]
    );
    const cloudCashflows = normalizeSavedFreedomCashflows(cloudHistory?.cashflows || []);
    const savedCashflows = normalizeSavedFreedomCashflows(saved.cashflows);
    const currentCashflows = normalizeSavedFreedomCashflows(current.cashflows || []);
    // The authenticated cloud copy wins duplicate IDs over either local cache.
    // A fresh broker response is newest provider evidence and remains last.
    const mergedCashflows = mergeFreedomCashflowRows(
      mergeFreedomCashflowRows(
        mergeFreedomCashflowRows(savedCashflows, currentCashflows),
        cloudCashflows
      ),
      fetchedCashflows
    );

    // Broker cashflow retrieval is asynchronous. Read classifications and open
    // positions again immediately before allocating so a user edit made during
    // the fetch is not overwritten by a stale fee projection.
    const allocationState = portfolioStore.getState();
    const appClosedTrades = [...(allocationState.closedTrades || [])];
    const allocations = calculateFreedomMarginFeeAllocations(
      mergedCashflows,
      mergedExecutions,
      appClosedTrades,
      {
        trancheTypes: allocationState.activeTrancheTypes,
        trancheMixes: allocationState.activeTrancheMixes,
        openAppPositions: allocationState.positions
      }
    );
    const updatedExecutions = applyCashflowAllocationsToBrokerExecutions(
      mergedExecutions,
      allocations.brokerAllocations,
      allocations.brokerOpenAllocations
    );
    const openPositionFeeAllocations = mergedExecutions.length
      ? aggregateOpenBrokerMarginFeeAllocationsByTicker(mergedExecutions, allocations.brokerOpenAllocations)
      : allocations.appOpenAllocations;
    const updatedMarginPositions = applyCashflowAllocationsToMarginPositions(
      allocationState.positions || {},
      openPositionFeeAllocations
    );
    const updatedClosedTrades = applyCashflowAllocationsToClosedTrades(
      appClosedTrades,
      allocations.appAllocations,
      allocations.appAllocationDetails
    );
    const feeAuditUpdate = buildClosedHistoryFeeAuditUpdate(
      allocationState.transactionEvents || [],
      appClosedTrades,
      updatedClosedTrades,
      mergedCashflows
    );
    const nextState: Partial<PortfolioState> = {};
    if (JSON.stringify(allocationState.brokerExecutedTrades || []) !== JSON.stringify(updatedExecutions)) {
      nextState.brokerExecutedTrades = updatedExecutions;
    }
    if (JSON.stringify(allocationState.positions || {}) !== JSON.stringify(updatedMarginPositions)) {
      nextState.positions = updatedMarginPositions;
    }
    if (JSON.stringify(allocationState.cashflows || []) !== JSON.stringify(mergedCashflows)) {
      nextState.cashflows = mergedCashflows;
    }
    const previousState = allocationState;
    const closedHistoryChanged = JSON.stringify(appClosedTrades) !== JSON.stringify(feeAuditUpdate.closedTrades);
    const journalChanged = feeAuditUpdate.transactionEvents.length !== (allocationState.transactionEvents || []).length;
    if (feeAuditUpdate.rejectedCount > 0) {
      logAppMessage('[Closed History Sync Warning]: Some legacy closed-trade fee updates were retained unchanged because a linked sale event or complete source cashflow evidence was unavailable.');
    }
    if (Object.keys(nextState).length || closedHistoryChanged || journalChanged) {
      const committed = portfolioStore.commitClosedHistoryFeeSync(
        nextState,
        feeAuditUpdate.closedTrades,
        feeAuditUpdate.transactionEvents,
        false
      );
      if (!committed) {
        logAppMessage('[Closed History Sync Error]: The closed-history fee/audit snapshot could not be committed; prior history was preserved.');
        return false;
      }
    }
    // A session change may already have switched the canonical store to a
    // different account. Never restore this operation's prior account snapshot
    // into the newly active session.
    if (!isCurrentSession()) return false;

    // The full history is checkpointed to the separate encrypted cloud-history
    // record below. Do not duplicate the entire multi-megabyte history in
    // localStorage on every scheduled sync; retain the previous local cache.
    const persisted = savePortfolioStateSnapshot(portfolioStore.getState());
    if (!persisted) {
      // Roll back only while the captured account generation still owns the
      // canonical store; a late storage failure must not overwrite a new login.
      if (isCurrentSession()) {
        portfolioStore.restoreInMemorySnapshot(previousState);
        state = portfolioStore.getState();
      }
      logAppMessage('[Closed History Sync Error]: Could not persist the local portfolio snapshot; cloud history was not changed.');
      return false;
    }
    state = portfolioStore.getState();
    if (!isCurrentSession()) return false;

    const mergedHistory = {
      brokerExecutedTrades: updatedExecutions,
      cashflows: mergedCashflows
    };
    const localHistorySaved = await saveSavedHistory(mergedHistory);
    if (!localHistorySaved) {
      logAppMessage('[Closed History Cache Warning]: Local IndexedDB history cache could not be updated; the encrypted cloud-history checkpoint will still be attempted.');
    }
    const normalizedCloudHistory = cloudHistory ? {
      brokerExecutedTrades: cloudExecutions,
      cashflows: cloudCashflows
    } : null;
    if (
      (!normalizedCloudHistory || JSON.stringify(mergedHistory) !== JSON.stringify(normalizedCloudHistory)) &&
      (updatedExecutions.length > 0 || mergedCashflows.length > 0)
    ) {
      const pushed = await pushCloudHistory(mergedHistory, undefined, undefined, {
        isCurrentSession
      });
      if (!isCurrentSession()) return false;
      if (!pushed) {
        logAppMessage('[Closed History Sync Warning]: Local cashflows and trades are saved, but the cloud history checkpoint was not confirmed.');
        return false;
      }
    }

    if (shouldFetchCashflows) {
      if (!hasCashflowBaseline && !markFreedomCashflowHistoryBaseline(accountId)) {
        logAppMessage('[Closed History Sync Warning]: Cashflows are saved, but the completed-history baseline could not be recorded; the next sync will retry a full read.');
        return false;
      }
      // Advance only to the trade set whose date range was used for this fetch.
      // A newer fill arriving during the request remains eligible for the next pass.
      if (!markFreedomCashflowTradeCheckpoint(accountId, latestTradeCheckpoint)) {
        logAppMessage('[Closed History Sync Warning]: Cashflows are saved, but the latest trade checkpoint could not be recorded; the next refresh will retry.');
        return false;
      }
    }
    return true;
  } catch (error) {
    if (isCurrentSession()) {
      logSafeDiagnostic('warn', 'closed-history', error);
    }
    return false;
  }
}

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

const pageDataLoadingCoordinator = createPageDataLoadingCoordinator({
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
    quotes: (trigger) => refreshAllLivePrices(trigger === 'startup'),
    'broker-account': () => refreshSupplementalPortfolioData(),
    'closed-history': () => currentAccountRole === 'admin' ? syncAdminClosedHistory('scheduler') : false,
    'guest-projection': () => currentAccountRole === 'guest' ? pullGuestPortfolioSnapshot() : false,
    'portfolio-checkpoint': () => currentAccountRole === 'admin' ? pushStateToCloud(true, false) : false
  },
  onError: (_domain, error) => logSafeDiagnostic('warn', 'startup', error)
});

const portfolioAutoRefresh = createPortfolioAutoRefreshScheduler({
  getRole: () => currentAccountRole,
  isVisible: () => !document.hidden,
  isWorkspaceReady: () => initialWorkspaceSyncSettled,
  refreshActivePage: (trigger) => pageDataLoadingCoordinator.refreshActivePage(trigger),
  // Preserve the existing comprehensive role-specific Manual Sync callbacks.
  refreshQuotes: () => refreshAllLivePrices(),
  refreshSupplemental: () => refreshSupplementalPortfolioData(),
  syncState: () => currentAccountRole === 'admin' ? pushStateToCloud(true, false) : undefined,
  syncHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('scheduler') : undefined,
  onError: (_source, error) => {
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

function exportBackupJSON() {
  const exportState = createPortfolioBackupSnapshot(state);
  const backupBlob = createPortfolioBackupBlob(createPortfolioBackupEnvelope(exportState));
  const downloadUrl = URL.createObjectURL(backupBlob);
  const downloadAnchor = document.createElement('a');
  const filename = buildPortfolioBackupFilename();
  downloadAnchor.href = downloadUrl;
  downloadAnchor.download = filename;
  document.body.appendChild(downloadAnchor);
  downloadAnchor.click();
  downloadAnchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
  logSafeDiagnostic('info', 'browser-storage');
}

async function importBackupFile(file: File) {
  try {
    validatePortfolioBackupFileSize(file.size);
    const parsed = JSON.parse(await file.text());
    if (parsed && typeof parsed === 'object' && 'marginBalance' in parsed) {
      delete parsed.marginBalance;
    }
    const importedState: any = normalizePortfolioBackup(parsed);
    const importedPositionCount = Object.keys(importedState.positions || {}).length;
    const importedCashHoldingCount = Array.isArray(importedState.cashCushion?.holdings)
      ? importedState.cashCushion.holdings.length
      : 0;
    if (!confirm(
      `Restore "${file.name}" (${importedPositionCount} margin positions, ${importedCashHoldingCount} cash holdings)? ` +
      `This replaces this browser's portfolio and, if cloud sync is available, the shared administrator workspace. ` +
      `Export a current backup first if you may need the existing data.`
    )) {
      logAppMessage('[Backup Import]: Import cancelled; the current portfolio was not changed.');
      return;
    }

    importedState.lastUpdated = Date.now();
    commitPortfolioBackupImport(
      importedState,
      (snapshot) => portfolioStore.importState(snapshot as any),
      translateText('Backup transaction history conflicts with this device or is not supported.', getAppLanguage())
    );
    state = portfolioStore.getState();
    // importState is already the atomic local commit; schedule cloud sync only
    // after it succeeds instead of persisting the same snapshot a second time.
    await pushStateToGist(true, true);
    renderBoard();
    logSafeDiagnostic('info', 'browser-storage');
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
    const message = error instanceof Error ? error.message : String(error);
    showToast(`Backup import failed: ${message}`, 'error');
  }
}

let appInitialized = false;

function hideStartupLoading() {
  emitUiEvent('app:startup-state', { visible: false, failed: false });
}

setSecretGetter(() => getGatewaySecret());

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
    if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
    gistSyncTimeout = null;
  },
  activateWorkspaceStorage: async (user) => {
    // Remove the previous identity's in-memory portfolio before any asynchronous
    // storage work. Do not persist this temporary blank over the outgoing scope.
    if (!portfolioStore.replaceWorkspace(createBlankPortfolioState(), false)) {
      throw new Error('The previous portfolio workspace could not be cleared safely.');
    }
    state = portfolioStore.getState();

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
    state = portfolioStore.getState();
  },
  clearWorkspaceOnAuthFailure: async () => {
    // Authentication has already failed. Clear visible in-memory data before
    // waiting for IndexedDB or any other asynchronous offline-scope work.
    portfolioStore.replaceWorkspace(createBlankPortfolioState(), false);
    state = portfolioStore.getState();
    try {
      await activatePortfolioStorageScope('offline');
    } catch {
      // Keep the authentication failure path available if storage is unavailable.
    }
  },
  emitUserChanged: (user) => emitUiEvent('auth:user-changed', { user }),
  showToast,
  logoutAccount,
  clearSavedGatewaySecret: () => saveGatewaySecret(''),
  persistGatewaySecret,
  clearStoreGatewaySecret: () => portfolioStore.setState({ gatewaySecret: '' }),
  reloadPage: () => window.location.reload()
});
const { publishCurrentUser, requireAdmin } = portfolioSessionRuntime;

const portfolioAuthenticationRuntime = createPortfolioAuthenticationRuntime({
  validateGatewaySecret,
  saveGatewaySecret,
  publishCurrentUser,
  getAccountRole: () => currentAccountRole,
  isAppInitialized: () => appInitialized,
  setAppInitialized: (initialized) => { appInitialized = initialized; },
  persistGatewaySecret,
  setPortfolioGatewaySecret: (secret) => portfolioStore.setState({ gatewaySecret: secret }),
  showToast,
  emitGatewaySecretAuthenticated: (secret) => {
    emitUiEvent('settings:gateway-secret-authenticated', { secret });
  },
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
  beginWorkspaceActivation: () => startupCloudWriteGate.beginWorkspaceActivation(),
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
    state = portfolioStore.getState();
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
  showSavedAdminView: () => switchView(state.activeView),
  scrollWorkspace: () => emitUiEvent('app:scroll-workspace'),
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
  renderBoardAnalystConsensus: () => renderBoardAnalystConsensus(getMarketInsightsTicker(state)),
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
    state = portfolioStore.getState();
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

function bindStartupActions() {
  portfolioStartupLifecycleRuntime.bind();
  bindPortfolioNavigationRuntime({
    getAccountRole: () => currentAccountRole,
    getActiveView: () => portfolioStore.getState().activeView,
    setActiveView,
    refreshLivePrices: () => refreshAllLivePrices(true)
  });
  bindPortfolioSyncRuntime({
    getAccountRole: () => currentAccountRole,
    getAccountSessionKey: () => {
      const session = currentAccountSessionGuard.capture();
      // Include the generation so signing out and back into the same account
      // cannot make an older sync appear current again.
      return session ? `${session.identity}:${session.generation}` : null;
    },
    refreshBrokerAccount: portfolioBrokerRefreshRuntime.refreshAccountInfo,
    refreshExecutedTrades: () => portfolioBrokerRefreshRuntime.refreshExecutedTrades('interactive'),
    refreshActiveOrders: portfolioBrokerRefreshRuntime.refreshActiveOrders,
    refreshQuotes: () => refreshAllLivePrices(true),
    pushCloud: async () => {
      state = portfolioStore.getState();
      return pushStateToCloud(true, true);
    },
    syncClosedHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('manual') : Promise.resolve(false),
    pullGuestSnapshot: refreshGuestPortfolioSnapshot,
    translateText,
    showToast,
    logAppMessage,
    getSyncStatus: getCloudSyncStatus,
    setSyncStatus: setCloudSyncStatus
  });
  addUiEventListener('portfolio:page-data-demand', (event) => {
    const request = pageDataLoadingCoordinator.requestPage(
      event.detail.view,
      event.detail.trigger,
      event.detail.section
    );
    if (event.detail.resolve) void request.then(event.detail.resolve, () => event.detail.resolve?.(false));
  });
  addUiEventListener('settings:save-portfolio-settings', (event) => {
    void requireAdmin('change portfolio planning settings').then((allowed) => {
      if (!allowed) return;
      const settings = normalizePortfolioSettings(event.detail.settings);
      if (!portfolioStore.setState({ portfolioSettings: settings })) {
        showToast(translateText('Portfolio settings could not be saved.', getAppLanguage()), 'error');
        return;
      }
      state = portfolioStore.getState();
      pushStateToGist();
      showToast(translateText('Portfolio settings saved.', getAppLanguage()), 'success');
      renderBoard();
    });
  });
  addUiEventListener('settings:reset-portfolio-settings', () => {
    void requireAdmin('reset portfolio planning settings').then((allowed) => {
      if (!allowed) return;
      if (!portfolioStore.setState({ portfolioSettings: DEFAULT_PORTFOLIO_SETTINGS })) {
        showToast(translateText('Portfolio settings could not be reset.', getAppLanguage()), 'error');
        return;
      }
      state = portfolioStore.getState();
      pushStateToGist();
      showToast(translateText('Portfolio settings restored to defaults.', getAppLanguage()), 'success');
      renderBoard();
    });
  });
  addUiEventListener('settings:save-broker-rules', (event) => {
    void requireAdmin('change broker rules').then((allowed) => {
      if (allowed) saveBrokerRuleInputs(event.detail.values);
    });
  });
  addUiEventListener('settings:reset-broker-rules', () => {
    void requireAdmin('reset broker rules').then((allowed) => {
      if (allowed) resetBrokerRules();
    });
  });
  addUiEventListener('settings:save-api-keys', (event) => {
    void (async () => {
      let saved = false;
      try {
        saved = await saveApiKeys({
          secret: event.detail.secret,
          showToast: (message, type) => showToast(message, type as any),
          logAppMessage
        });
        if (saved) {
          portfolioStore.setState({ gatewaySecret: event.detail.secret.trim() });
          await syncCloudState('pull');
        }
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), 'error');
      } finally {
        event.detail.resolve(saved);
      }
    })();
  });

  portfolioSessionRuntime.bindLogout();
  addUiEventListener('auth:admin-preview-start', (event) => {
    void adminGuestPreviewRuntime.start(event.detail.userId).then(
      () => event.detail.resolve(),
      (error) => event.detail.resolve(error instanceof Error ? error.message : 'Could not open guest preview.')
    );
  });
  addUiEventListener('auth:admin-preview-return', (event) => {
    void adminGuestPreviewRuntime.returnToAdmin().then(
      () => event.detail.resolve(),
      (error) => event.detail.resolve(error instanceof Error ? error.message : 'Could not return to the administrator workspace.')
    );
  });
  addUiEventListener('settings:pull-cloud-state', () => {
    if (!window.confirm(translateText("Pulling cloud will replace this device's local portfolio with the shared KV cloud snapshot. Any changes that have not synced can be lost. Export a JSON backup first if you may need them. Continue?"))) return;
    void syncCloudState('pull', { replaceLocalState: true });
  });
  addUiEventListener('settings:change-refresh-interval', (event) => {
    const normalizedIntervalMs = setQuoteRefreshInterval(event.detail.intervalMs);
    emitUiEvent('settings:refresh-interval-changed', { intervalMs: normalizedIntervalMs });
    if (event.detail.refreshNow && normalizedIntervalMs > 0) {
      void portfolioAutoRefresh.refreshNow();
    }
  });
  addUiEventListener('settings:export-backup', () => {
    void requireAdmin('export portfolio backups').then((allowed) => {
      if (allowed) exportBackupJSON();
    });
  });
  addUiEventListener('settings:reset-to-blank-state', () => {
    void requireAdmin('reset the portfolio').then((allowed) => {
      if (allowed) resetToBlankState();
    });
  });
  addUiEventListener('settings:backup-import-file', (event) => {
    void requireAdmin('import portfolio backups').then((allowed) => {
      if (allowed) void importBackupFile(event.detail.file);
    });
  });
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
