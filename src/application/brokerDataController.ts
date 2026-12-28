
import type { BrokerAssumptions } from '../types/portfolio';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { BrokerEventName, BrokerEventPayloads } from '../services/brokerEventBus';
import { addBrokerEventListener } from '../services/brokerEventBus';
import { classifyFreedomPortfolio, applyActiveLimitSellTargets, canApplyFreedomBrokerBalance, getActiveTrancheType, getActiveLimitSellTargets, getActiveTranchesFromTrades, normalizeActiveTrancheMix } from '../domain/freedomPortfolio';
import { getPositiveMarketPrice } from '../domain/portfolioValuation';
import { getAssignableActiveTrancheCashQuantity } from '../domain/activeTrancheGuestAssignment';
import { preservePersistedBrokerFeeAllocations } from '../domain/closedHistoryFees';
import { resolveCommissionConfig } from '../domain/portfolio';
import type { PortfolioState } from '../types/portfolio';

interface BrokerEventPortfolioStore {
  getState(): PortfolioState;
  setState(partial: Partial<PortfolioState>): boolean;
}

interface BrokerGuestAssignmentRuntime {
  setBrokerTradeHistoryLoaded(loaded: boolean): void;
  publishGuestPortfolioSnapshots(): Promise<unknown>;
}

export interface BrokerDataEventControllerDependencies {
  store: BrokerEventPortfolioStore;
  getAccountRole(): 'admin' | 'guest' | null;
  getBrokerAssumptions(): BrokerAssumptions;
  requireAdmin(action: string): Promise<boolean>;
  loadSavedBrokerExecutions(): FreedomExecutedTrade[];
  guestAssignments: BrokerGuestAssignmentRuntime;
  pushCloudState(): Promise<boolean>;
  saveState(state: PortfolioState, afterSave?: () => Promise<boolean>): void;
  renderBoard(): void;
  showToast(message: string, tone?: 'success' | 'warning' | 'error'): void;
  translateText(message: string): string;
  logAppMessage(message: string): void;
  logDiagnostic(level: 'info' | 'warn', area: 'broker-data', details?: unknown): void;
}

export interface BrokerDataEventController {
  bind(): () => void;
}

/** Binds broker-owned observations into the canonical app workspace without rewriting local cost basis. */
export function createBrokerDataEventController(
  dependencies: BrokerDataEventControllerDependencies
): BrokerDataEventController {
  const portfolioStore = dependencies.store;
  const getAccountRole = dependencies.getAccountRole;
  const TRADERNET_RULES = dependencies.getBrokerAssumptions();
  const requireAdmin = dependencies.requireAdmin;
  const loadSavedBrokerExecutions = dependencies.loadSavedBrokerExecutions;
  const guestPortfolioAssignmentRuntime = dependencies.guestAssignments;
  const pushStateToCloud = dependencies.pushCloudState;
  const saveState = dependencies.saveState;
  const renderBoard = dependencies.renderBoard;
  const showToast = dependencies.showToast;
  const translateText = dependencies.translateText;
  const logAppMessage = dependencies.logAppMessage;
  const logSafeDiagnostic = dependencies.logDiagnostic;

  let activeLimitSellTargets: Record<string, number> = {};
  let activeOrdersRefreshWarned = false;
  let accountRefreshWarned = false;

  const bind = (): (() => void) => {
    const disposers: Array<() => void> = [];
    const bindEvent = <K extends BrokerEventName>(
      type: K,
      listener: (payload: BrokerEventPayloads[K]) => void
    ): void => {
      disposers.push(addBrokerEventListener(type, listener));
    };

// Freedom is authoritative for broker-reported account balance, aggregate
// holdings and available broker prices. App-owned lots/cost basis remain local.
bindEvent('broker:account-info', (snapshot) => {
  if (getAccountRole() !== 'admin') return;
  if (!snapshot || snapshot.loaded !== true || !Array.isArray(snapshot.positions) || !Array.isArray(snapshot.balances)) return;
  accountRefreshWarned = false;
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
bindEvent('broker:account-info-snapshot', (snapshot) => {
  if (getAccountRole() !== 'admin') return;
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

bindEvent('broker:executed-trades-error', () => {
  if (getAccountRole() === 'admin') guestPortfolioAssignmentRuntime.setBrokerTradeHistoryLoaded(false);
});

bindEvent('broker:executed-trades', (trades) => {
  if (getAccountRole() !== 'admin') return;
  if (!Array.isArray(trades)) return;
  guestPortfolioAssignmentRuntime.setBrokerTradeHistoryLoaded(true);
  const current = portfolioStore.getState();
  // portfolioStore.setState persists synchronously. Reattach local fee allocations
  // BEFORE setting raw broker rows, otherwise this listener overwrites the
  // separately persisted, fee-enriched history before ClosedHistoryDesk handles
  // the same event.
  const savedFeeRows = loadSavedBrokerExecutions();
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

bindEvent('broker:set-active-tranche-type', async (detail) => {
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

bindEvent('broker:active-orders', (orders) => {
  if (getAccountRole() !== 'admin') return;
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

bindEvent('broker:active-orders-error', () => {
  if (getAccountRole() !== 'admin' || activeOrdersRefreshWarned) return;
  // Keep the last known targets on failure and avoid repeating a warning on every poll.
  activeOrdersRefreshWarned = true;
  showToast(translateText('Freedom active orders are unavailable — existing position targets are unchanged.'), 'warning');
  logAppMessage(translateText('[Freedom Warning] Active-order refresh failed; existing position targets were left unchanged.'));
});

bindEvent('broker:account-info-error', (issue) => {
  const shouldNotify = !accountRefreshWarned;
  accountRefreshWarned = true;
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
  if (!shouldNotify) return;
  showToast('Freedom account data unavailable — saved portfolio data is being retained.', 'warning');
  if (issue?.quality === 'partial' && issue.warnings.length > 0) {
    logSafeDiagnostic('warn', 'broker-data', issue);
    return;
  }
  logAppMessage('[Freedom Warning] Account refresh failed; retained local data and marked the last broker snapshot stale.');
});

    return () => disposers.splice(0).forEach((dispose) => dispose());
  };

  return { bind };
}
