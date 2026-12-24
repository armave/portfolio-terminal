import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { createAuthSessionController, createAuthSessionStateStore } from '../application/authSessionController';
import { createSyncController, createPortfolioSyncController } from '../application/syncController';
import { createMarketDataController, createMarketDataStatusStore } from '../application/marketDataController';
import { createNavigationController } from '../application/navigationController';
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
  calculateProjectedDebt,
  calculateMarginInterest,
  createPortfolioBackupSnapshot,
  normalizePortfolioBackup,
  MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS,
  type LegacyPortfolioState
} from '../domain/portfolio';
import {
  calculateTargetUpsidePercent,
} from '../features/quotes/sentiment';
import { nextLiveQuoteRequestSequence } from '../services/quoteProvider';
import type { FreedomQuoteStreamRuntime } from '../services/freedomQuoteStreamRuntime';
import { setFreedomQuoteStreamStatus } from '../services/freedomQuoteStreamStatus';
import type { FreedomAccountStreamRuntime } from '../services/freedomAccountStreamRuntime';
import {
  recordFreedomAccountRestProbeResult,
  resolveFreedomAccountRefreshMode
} from '../services/freedomAccountStreamHealth';
import {
  refreshTrackedQuotes,
  QUOTE_SNAPSHOT_SUCCESS_TTL_MS,
  QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
} from '../services/quotePolling';
import { createQuoteRefreshCoordinator } from '../services/quoteRefreshCoordinator';
import { launchBackgroundTask } from '../services/launchBackgroundTask';
import { createCloudStatePushCoordinator } from '../services/cloudStatePushCoordinator';
import { createPortfolioBrokerRefreshRuntime } from '../services/portfolioBrokerRefreshRuntime';
import { refreshBrokerSnapshotsInPriorityOrder } from '../services/portfolioBrokerRequestRuntime';
import { createPortfolioStartupLifecycleRuntime } from '../services/portfolioStartupLifecycleRuntime';
import { resetPortfolioRuntime } from '../services/portfolioResetRuntime';
import { repairCurrentBrowserAppCache } from '../services/browserProfileRepairRuntime';
import { createPortfolioEquitySyncRuntime } from '../services/portfolioEquitySyncRuntime';
import { createBrokerNetAssetsHistoryRuntime } from '../services/brokerNetAssetsHistoryRuntime';
import { getLatestCompletedBrokerReportDate, resolveBrokerNetAssetsHistoryStartDate } from '../domain/brokerNetAssetsHistory';
import { applyPortfolioDerivedCache, extractPortfolioDerivedCache } from '../domain/portfolioDerivedCache';
import { buildNetAssetsPeriodBounds } from '../domain/portfolioNetAssetsChart';
import { createTradesHistorySyncRuntime, type TradesHistorySyncMode, type TradesHistorySyncSource } from '../application/history/tradesHistorySyncRuntime';
import { createAdminClosedHistorySyncOperation } from '../application/history/adminClosedHistorySyncOperation';
import { createPortfolioStartupRuntime, type PortfolioStartupPreparation } from '../services/portfolioStartupRuntime';
import { createPortfolioAuthenticatedStartupRuntime } from '../services/portfolioAuthenticatedStartupRuntime';
import { preloadDeskChunks } from '../services/deskChunkPreloader';
import { createPortfolioDataLoadingRuntime } from '../application/portfolioDataLoadingRuntime';
import { createStartupCloudWriteGate } from '../services/startupCloudWriteGate';
import { createPortfolioSessionRuntime } from '../services/portfolioSessionRuntime';
import { createPortfolioAuthenticationRuntime } from '../services/portfolioAuthenticationRuntime';
import { createAdminGuestPreviewRuntime } from '../services/adminGuestPreviewRuntime';
import {
  DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
  DEFAULT_GUEST_REFRESH_INTERVAL_MS,
  normalizeQuoteRefreshInterval
} from '../services/portfolioAutoRefresh';
import { getMarketInsightsTicker, getPortfolioNetSaleProceeds, getPortfolioProjectionTickers, isCurrentMarketInsightsTicker } from '../domain/portfolioSelectors';
import { DEFAULT_PORTFOLIO_SETTINGS, normalizePortfolioSettings } from '../domain/portfolioSettings';
import {
  getPositiveMarketPrice,
  isValidFreeCashInput,
  isValidSignedAccountBalance
} from '../domain/portfolioValuation';
import { commitPortfolioBackupImport } from '../application/backup/backupImport';
import { buildPortfolioBackupFilename, createPortfolioBackupBlob, createPortfolioBackupEnvelope, validatePortfolioBackupFileSize } from '../services/portfolioBackupFile';
import { getLatestRolloverTimestamp, getRolloverTimestampForLocalDate, getZonedDateParts, shiftCalendarDate } from '../domain/rolloverCalendar';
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
  prepareSessionStartupBundle,
  validateGatewaySecret,
  getUserForGatewaySecret,
  getAuthStatus,
  getCurrentUser,
  listUsers,
  logoutAccount,
  startAdminGuestPreviewSession,
  endAdminGuestPreviewSession,
  clearFreedomTradeNetStreamSnapshotCache,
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
import { preservePersistedBrokerFeeAllocations } from '../domain/closedHistoryFees';
import { normalizeSavedFreedomCashflows, parseFreedomCashflowDate } from '../domain/freedomCashflows';
import { createFreedomMarginFeeAllocationInputKey } from '../domain/freedomMarginFees';
import { applyActiveLimitSellTargets, canApplyFreedomBrokerBalance, classifyFreedomPortfolio, getActiveTrancheType, getActiveLimitSellTargets, getActiveTranchesFromTrades, normalizeActiveTrancheMix } from '../domain/freedomPortfolio';
import { getAssignableActiveTrancheCashQuantity } from '../domain/activeTrancheGuestAssignment';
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
let gistSyncTimeout: ReturnType<typeof setTimeout> | null = null;
let guestCloudRefreshInFlight: Promise<unknown> | null = null;
let lastRenderedDeskView: string | null = null;
let initialQuoteRefreshPending = false;
type BoardAnalystCacheEntry = NonNullable<Awaited<ReturnType<typeof fetchBoardAnalystTarget>>> & {
  fetchedAt: number;
  refreshAt: number;
};
interface BoardAnalystError { failedAt: number; message: string; }
const boardAnalystSnapshots = new Map<string, BoardAnalystCacheEntry>();
const boardAnalystErrors = new Map<string, BoardAnalystError>();
const boardAnalystRequests = new Map<string, Promise<void>>();
function showToastWithStringVariant(message: string, variant?: string): void {
  const typedVariant: ToastVariant | undefined =
    variant === 'info' || variant === 'success' || variant === 'warning' || variant === 'error'
      ? variant
      : undefined;
  showToast(message, typedVariant);
}

const BOARD_ANALYST_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BOARD_ANALYST_RETRY_MS = 5 * 60 * 1000;
const BOARD_ANALYST_STALE_RETRY_MS = 5 * 60 * 1000;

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
    pushStateToCloud();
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
  pushStateToCloud();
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
  const marginQuantities = Object.values(portfolioStore.getState().positions || {}).reduce((quantities, position) => {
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
  saveState(portfolioStore.getState(), pushStateToCloud);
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
        saveState(portfolioStore.getState());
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

function getRequiredBrokerNetAssetsHistoryStartDate(
  preference = getPortfolioPerformancePeriodPreference()
): string | null {
  const state = portfolioStore.getState();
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

const marketDataStatusStore = createMarketDataStatusStore();

const brokerNetAssetsHistoryRuntime = createBrokerNetAssetsHistoryRuntime({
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
  getRange: () => ({
    startDate: getRequiredBrokerNetAssetsHistoryStartDate() || new Date().toISOString().slice(0, 10),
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
  onStatus: (_scope, status) => marketDataStatusStore.setStatus(status),
  minimumRequestIntervalMs: 1_050,
  maxReportsPerBatch: 50,
  scheduleNextBatch: (callback, delayMs) => {
    const timer = window.setTimeout(callback, delayMs);
    return () => window.clearTimeout(timer);
  }
});

function settleInitialWorkspaceSync(): void {
  initialWorkspaceSyncSettled = true;
  portfolioEquitySyncRuntime.flushDeferredPerformanceSnapshot();
  void brokerNetAssetsHistoryRuntime.sync();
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
  
  const requestSession = currentAccountSessionGuard.capture();
  if (!requestSession) return false;
  const sessionKey = `${requestSession.identity}:${requestSession.generation}`;

  const doPush = async (): Promise<boolean> => {
    const request = cloudStatePushCoordinator.run(sessionKey, async ({ announceProgress: reportProgress }) => {
      // A debounced or coalesced callback may outlive the session that requested
      // it. Never dispatch it into a different authenticated workspace.
      if (!currentAccountSessionGuard.isCurrent(requestSession)) return false;
      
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

async function pullCloudAndRewriteLocal(
  parsedState: Record<string, unknown>,
  replaceLocalState = false,
  cloudAuthoritative = false,
  isCurrentSession: () => boolean = () => true
): Promise<void> {
  if (!isCurrentSession()) return;
  const currentState = portfolioStore.getState();
  const currentView = currentState.activeView;
  // A legacy cloud snapshot is migrated against cloud defaults and its own
  // closed trades, never against positions retained only on this device.
  const migrationFallback: Partial<PortfolioState> = cloudAuthoritative
    ? {
      ...createBlankPortfolioState(),
      closedTrades: Array.isArray(parsedState.closedTrades)
        ? parsedState.closedTrades as PortfolioState['closedTrades']
        : []
    }
    : currentState;
  const compatibleCloudState = migrateLegacyCloudHoldingsToPositions(
    parsedState as unknown as Partial<PortfolioState>,
    migrationFallback
  );
  const mergedStateBase = cloudAuthoritative
    ? {
      ...createBlankPortfolioState(),
      ...compatibleCloudState,
      // Device-owned credentials and independently persisted history stay local.
      gatewaySecret: currentState.gatewaySecret,
      marginBalance: (currentState as unknown as Record<string, unknown>).marginBalance,
      brokerExecutedTrades: currentState.brokerExecutedTrades,
      cashflows: currentState.cashflows,
      closedHistory: currentState.closedHistory
    }
    : { ...currentState, ...compatibleCloudState };
  const mergedState = applyPortfolioDerivedCache(
    mergedStateBase,
    extractPortfolioDerivedCache(currentState)
  );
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
    switchView(portfolioStore.getState().activeView);
  console.info("[Sync]: Cloud state ingested successfully.");
  document.getElementById('mainTerminalView')?.scrollIntoView({ behavior: 'auto', block: 'start' });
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
      state: portfolioStore.getState(),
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
      const currentState = portfolioStore.getState();
      const migrationFallback: Partial<PortfolioState> = cloudAuthoritative
        ? {
          ...createBlankPortfolioState(),
          closedTrades: Array.isArray(parsedState.closedTrades)
            ? parsedState.closedTrades as PortfolioState['closedTrades']
            : []
        }
        : currentState;
      const compatibleCloudState = migrateLegacyCloudHoldingsToPositions(
        parsedState as unknown as Partial<PortfolioState>,
        migrationFallback
      );
      const mergedStateBase = cloudAuthoritative
        ? {
          ...createBlankPortfolioState(),
          ...compatibleCloudState,
          // Device-owned credentials and independently persisted history stay local.
          gatewaySecret: currentState.gatewaySecret,
          marginBalance: (currentState as unknown as Record<string, unknown>).marginBalance,
          brokerExecutedTrades: currentState.brokerExecutedTrades,
          cashflows: currentState.cashflows,
          closedHistory: currentState.closedHistory
        }
        : { ...currentState, ...compatibleCloudState };
      const mergedState = applyPortfolioDerivedCache(
        mergedStateBase,
        extractPortfolioDerivedCache(currentState)
      );
      const applied = cloudAuthoritative
        ? await portfolioStore.replaceFromAuthoritativeCloudSnapshotWithRecovery(
          mergedState,
          () => requestSession !== null && currentAccountSessionGuard.isCurrent(requestSession)
        )
        : portfolioStore.importState(loadSavedState(mergedState));
      if (!applied) return false;
            return true;
    },
    showToast: showToastWithStringVariant,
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

function applyOvernightRollover(): boolean {
  const now = new Date();
  const currentState = portfolioStore.getState();
  if (!Number.isFinite(Number(currentState.lastRolloverTimestamp)) || Number(currentState.lastRolloverTimestamp) <= 0) {
    const initialized = portfolioStore.setLastRolloverTimestamp(getLatestRolloverTimestamp(now, TRADERNET_RULES.rolloverHour, TRADERNET_RULES.rolloverMinute, TRADERNET_RULES.rolloverTimeZone));
    if (initialized) saveState(portfolioStore.getState(), pushStateToCloud);
    return initialized;
  }

  let elapsedCycles = 0;
  const lastRolloverTimestamp = Number(currentState.lastRolloverTimestamp);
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

  if (elapsedCycles > 0 && Math.abs(currentState.balance) > 0) {
    const currentDebt = Math.abs(currentState.balance);
    const compoundedDebt = calculateProjectedDebt(currentDebt, getDailyRate(), elapsedCycles);
    const interestAccrued = calculateMarginInterest(currentDebt, getDailyRate(), elapsedCycles);

    const tickers = Object.keys(currentState.positions);
    const totalInvested = getTotalPortfolioInvested(currentState);
    const recordAsRealized = tickers.length === 0 || totalInvested === 0;

    if (!portfolioStore.applyRollover(compoundedDebt, interestAccrued, now.getTime(), recordAsRealized)) return false;
    const msg = `Applied ${elapsedCycles} rollover cycle${elapsedCycles > 1 ? 's' : ''}: accrued interest $${interestAccrued.toFixed(2)}, new margin debt $${compoundedDebt.toFixed(2)}.`;
    addToast(msg, 'info');
  } else if (elapsedCycles > 0) {
    if (!portfolioStore.setLastRolloverTimestamp(now.getTime())) return false;
    saveState(portfolioStore.getState(), pushStateToCloud);
  }
  return true;
}

function setActiveView(view: string) {
  const normalizedView = view === 'BALANCE' ? 'CASH_CUSHION' : (view || 'COMBINED');
  // Desk selection is a per-browser preference. The store persists it locally;
  // a tab switch should not POST the entire shared portfolio to KV.
  portfolioStore.setActiveView(normalizedView);
    renderBoard();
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
        profile: data.profile,
        cacheMetadata: data.cacheMetadata
      };
    }
  } catch (err: unknown) {
    logSafeDiagnostic('warn', 'market-data', err);
  }

  throw new Error(`Analyst price target unavailable via proxy for ${cleanTicker}.`);
}

function renderBoardAnalystConsensus(ticker: string, force = false) {
  const currentState = portfolioStore.getState();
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
  if (!ticker || !currentState.positions[ticker]) {
    hideConsensus();
    return;
  }

  const now = Date.now();
  const snapshot = boardAnalystSnapshots.get(ticker);
  const error = boardAnalystErrors.get(ticker);
  const currentPrice = Number(currentState.positions[ticker].currentPrice);

  if (!force && snapshot && now < snapshot.refreshAt) {
    const upside = calculateTargetUpsidePercent(snapshot.targetPrice, currentPrice);
    const analystCount = typeof snapshot.numberOfAnalysts === 'number' &&
      Number.isFinite(snapshot.numberOfAnalysts) && snapshot.numberOfAnalysts > 0
      ? snapshot.numberOfAnalysts
      : undefined;
    const targetLabel = `${analystTargetLabel} · ${snapshot.source}${snapshot.cacheMetadata?.freshness === 'stale' ? ' · ' + translateText('Stale', getAppLanguage()) : ''}`;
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
        `${snapshot.source} analyst target ${formatUSD(snapshot.targetPrice)}; ${upsideText} from current price ${formatUSD(currentPrice)}.${snapshot.cacheMetadata?.freshness === 'stale' ? ' ' + translateText('Stale', getAppLanguage()) : ''}`,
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
        `${snapshot.source} analyst target ${formatUSD(snapshot.targetPrice)}. Current price is unavailable for comparison.${snapshot.cacheMetadata?.freshness === 'stale' ? ' ' + translateText('Stale', getAppLanguage()) : ''}`,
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
    if (!result) return;
    const receivedAt = Date.now();
    const fetchedAt = result.cacheMetadata?.fetchedAt ?? receivedAt;
    const refreshAt = result.cacheMetadata?.freshness === 'stale'
      ? Math.min(receivedAt + BOARD_ANALYST_STALE_RETRY_MS, result.cacheMetadata.staleUntil)
      : result.cacheMetadata?.freshUntil ?? fetchedAt + BOARD_ANALYST_CACHE_TTL_MS;
    boardAnalystSnapshots.set(ticker, { ...result, fetchedAt, refreshAt });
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
    freedomAccountStreamRuntimePromise = import('../services/freedomAccountStreamAppRuntime')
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
    freedomQuoteStreamRuntimePromise = import('../services/freedomQuoteStreamAppRuntime')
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
        ...(cashHoldings || []).map((holding) => holding.ticker),
        ...(current.cashStocks || []).map((holding) => holding.ticker)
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
            saveState(portfolioStore.getState());
      renderBoard();
      logSafeDiagnostic('info', 'market-data');
      return true;
    }
    logAppMessage('[Warning]: The market quote snapshot returned no usable prices; the last-known-good ticker prices are retained.');
    return false;
  } catch (err: unknown) {
    logSafeDiagnostic('error', 'market-data', err);
    logAppMessage('[Error]: Market quote snapshot failed.');
    return false;
  }
}

function refreshAllLivePricesAfterCurrent(force = false): Promise<boolean> {
  return liveQuoteRefreshCoordinator.refreshAfterCurrent(force);
}

async function refreshSupplementalPortfolioData(forceAccountRest = false): Promise<boolean> {
  if (document.hidden) return false;

  if (currentAccountRole === 'admin') {
    const sessionKey = currentAccountId ? `admin:${currentAccountId}` : '';
    if (!sessionKey) return false;

    if (forceAccountRest) {
      // Margin Intelligence needs a new broker observation even while the live
      // account stream is healthy; the broker runtime keeps newer stream events
      // authoritative if one arrives while this bounded REST read is pending.
      return portfolioBrokerRefreshRuntime.refreshAccountInfo(true);
    }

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

function exportBackupJSON() {
  const exportState = createPortfolioBackupSnapshot(portfolioStore.getState());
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
    const importedState: LegacyPortfolioState = normalizePortfolioBackup(parsed);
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
      (snapshot) => portfolioStore.importState(snapshot as unknown as Partial<PortfolioState>),
      translateText('Backup transaction history conflicts with this device or is not supported.', getAppLanguage())
    );
        // importState is already the atomic local commit; schedule cloud sync only
    // after it succeeds instead of persisting the same snapshot a second time.
    await pushStateToCloud(true, true);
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
    if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
    gistSyncTimeout = null;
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
    syncBrokerNetAssetsHistory: () => brokerNetAssetsHistoryRuntime.sync(),
    status: marketDataStatusStore,
    onNetAssetsPeriodChanged: (change) => {
      if (currentAccountRole !== 'admin') return;
      const requiredStartDate = getRequiredBrokerNetAssetsHistoryStartDate(
        change as Parameters<typeof getRequiredBrokerNetAssetsHistoryStartDate>[0]
      );
      if (!requiredStartDate) return;
      const storedDates = (portfolioStore.getState().brokerNetAssetsHistory || [])
        .map(observation => observation.reportDate)
        .filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date))
        .sort();
      const earliestStoredDate = storedDates[0];
      if (!earliestStoredDate || requiredStartDate < earliestStoredDate) {
        void brokerNetAssetsHistoryRuntime.sync();
      }
    },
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
