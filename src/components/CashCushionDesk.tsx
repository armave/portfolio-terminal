import { nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { useState, useEffect, useReducer, useRef, useMemo, useCallback } from 'preact/hooks';
import { useDeviceDisclosure } from '../ui/useDeviceDisclosure';
import { portfolioStore, usePortfolioSelector } from '../store/portfolioStore';
import { formatUSD, formatQuoteMetadata } from '../utils/formatters';
import { sentimentLabel, calculateTargetUpsidePercent, type SentimentDirection } from '../features/quotes/sentiment';
import type { ActiveTrancheMix, ActiveTrancheType } from '../types/portfolio';
import { getActiveTrancheType, getActiveTranchesFromTrades, normalizeActiveTrancheMix, FreedomExecutedTradeLike } from '../domain/freedomPortfolio';
import { addBrokerEventListener, emitBrokerEvent } from '../services/brokerEventBus';
import { useQuoteRefreshInterval } from '../ui/useQuoteRefreshInterval';
import {
  ACTIVITY_INDICATOR_MIN_VISIBLE_MS,
  WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS,
  useDelayedActivityVisibility
} from '../ui/delayedActivityVisibility';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS, DEFAULT_GUEST_REFRESH_INTERVAL_MS } from '../services/portfolioAutoRefresh';
import { getCachedUsers, listUsers, fetchYahooDeepStockData, type AuthUser } from '../services/api';
import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
import { loadSavedHistory } from '../services/storage';
import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { mergeBrokerExecutionHistory, preservePersistedBrokerFeeAllocations } from '../domain/closedHistoryFees';
import { brokerExecutionHistoryReducer, createBrokerExecutionHistoryState } from '../domain/brokerExecutionHistoryState';
import { balanceSyncReducer, createBalanceSyncState } from '../domain/balanceSyncState';
import { createGuestDirectoryState, guestDirectoryReducer } from '../domain/guestDirectoryState';
import { getAssignableActiveTrancheCashQuantity } from '../domain/activeTrancheGuestAssignment';
import { getGuestAssignedCashHoldings, getGuestHoldingValuation } from '../domain/guestPortfolio';
import { useCloudSyncStatus } from '../ui/uiStateStore';
import { GuestPortfolioOverview } from './GuestPortfolioOverview';
import { CashCushionHoldingsSummary } from './CashCushionHoldingsSummary';
import { CashCushionGuestStocks } from './CashCushionGuestStocks';
import { CashCushionHoldingsTable } from './CashCushionHoldingsTable';
import { CashCushionPurchaseLots, type CashCushionPurchaseLotRowViewModel } from './CashCushionPurchaseLots';
import type { ActiveTrancheAllocationDraft } from './CashCushionFundingAllocationEditor';
import type { GuestAnalystTarget, GuestStockCardViewModel, CashHoldingTableRenderRow } from './cashCushionPresentation';
import { getAppLanguage, translateText } from '../services/i18n';
import { emitUiEvent } from '../ui/uiEventBus';
import {
  areCashCushionPortfolioStatesEqual,
  buildCashHoldingDisplayGroups,
  filterAndSortCashHoldingDisplayRows,
  type CashHoldingSortKey,
  getActiveTrancheMarketPrice,
  getCashHoldingDisplayMetrics,
  getReversibleBalanceAdjustmentEvents,
  selectCashCushionPortfolioState,
  shouldShowCashHoldingMarketDepth,
  summarizeCashHoldings,
  validateActiveTrancheMixDraft,
} from '../features/cash/cashCushionModel';
import { DeskLoading } from './DeskLoading';
import { DeskPageHeader } from './DeskPageHeader';
import { OperationActivityIndicator } from './OperationActivityIndicator';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';

const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

const EMPTY_TRANCHE_MIXES: Record<string, ActiveTrancheMix> = {};
const EMPTY_TRANCHE_TYPES: Record<string, ActiveTrancheType> = {};
const EMPTY_GUEST_ASSIGNMENTS: Record<string, string> = {};


export function CashCushionDesk({ showActiveTranches = false, isAdmin = false, guestUserId, isActive = true }: { showActiveTranches?: boolean; isAdmin?: boolean; guestUserId?: string; isActive?: boolean } = {}) {
  const state = usePortfolioSelector(selectCashCushionPortfolioState, areCashCushionPortfolioStatesEqual);
  const [holdingSearchQuery, setHoldingSearchQuery] = useState('');
  const holdingSearchInputRef = useRef<HTMLInputElement>(null);
  const [holdingSortKey, setHoldingSortKey] = useState<CashHoldingSortKey>('ticker');
  const [holdingSortDirection, setHoldingSortDirection] = useState<'asc' | 'desc'>('asc');
  const [unpricedOnly, setUnpricedOnly] = useState(false);
  const guestSyncStatus = useCloudSyncStatus();
  const [balanceAdjustmentReasons, setBalanceAdjustmentReasons] = useState<Record<string, string>>({});
  const [balanceAdjustmentNotice, setBalanceAdjustmentNotice] = useState('');
  const [pendingBalanceAdjustmentId, setPendingBalanceAdjustmentId] = useState<string | null>(null);
  const reversibleBalanceAdjustments = useMemo(
    () => getReversibleBalanceAdjustmentEvents(state.transactionEvents),
    [state.transactionEvents]
  );
  const submitBalanceAdjustmentReversal = (eventId: string) => {
    const reason = (balanceAdjustmentReasons[eventId] || '').trim();
    if (!reason) {
      setBalanceAdjustmentNotice('Enter a reason to reverse this adjustment.');
      return;
    }
    const reversed = portfolioStore.reverseBalanceAdjustment(eventId, reason);
    setBalanceAdjustmentNotice(reversed
      ? 'Balance adjustment reversed.'
      : 'Balance adjustment could not be reversed. The balance may have changed since the original adjustment.');
    setPendingBalanceAdjustmentId(null);
    if (reversed) {
      setBalanceAdjustmentReasons((current) => ({ ...current, [eventId]: '' }));
    }
  };
  const refreshIntervalMs = useQuoteRefreshInterval(guestUserId ? DEFAULT_GUEST_REFRESH_INTERVAL_MS : DEFAULT_ADMIN_REFRESH_INTERVAL_MS, guestUserId ? 'guest' : 'admin');
  const shouldReadBrokerHistory = !guestUserId && (showActiveTranches || isAdmin);
  const [marketDepthAvailable, setMarketDepthAvailable] = useState(() => shouldShowCashHoldingMarketDepth());
  useEffect(() => {
    if (!isActive) return;
    const refreshMarketSession = () => setMarketDepthAvailable(shouldShowCashHoldingMarketDepth());
    refreshMarketSession();
    const intervalId = window.setInterval(refreshMarketSession, 30_000);
    window.addEventListener('focus', refreshMarketSession);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', refreshMarketSession);
    };
  }, [isActive]);
  const [balanceSync, dispatchBalanceSync] = useReducer(
    balanceSyncReducer,
    undefined,
    () => createBalanceSyncState(Boolean(state.brokerAccountInfo?.loaded), isAdmin)
  );
  const initialBrokerHistoryRequestStarted = useRef(false);
  const [brokerExecutionHistory, dispatchBrokerExecutionHistory] = useReducer(
    brokerExecutionHistoryReducer<FreedomExecutedTradeLike>,
    undefined,
    () => {
      const savedTrades = shouldReadBrokerHistory
        ? freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data
        : [];
      const currentTrades = shouldReadBrokerHistory && Array.isArray(state.brokerExecutedTrades)
        ? state.brokerExecutedTrades
        : [];
      const completeCachedHistory = mergeBrokerExecutionHistory(
        savedTrades,
        preservePersistedBrokerFeeAllocations(currentTrades, savedTrades)
      );
      return createBrokerExecutionHistoryState(
        completeCachedHistory,
        [],
        shouldReadBrokerHistory
      );
    }
  );
  const brokerExecutionHistoryRef = useRef(brokerExecutionHistory);
  brokerExecutionHistoryRef.current = brokerExecutionHistory;
  const executedTrades = brokerExecutionHistory.trades;
  const executedTradesLoading = brokerExecutionHistory.status === 'loading';
  const retryBalance = () => {
    dispatchBalanceSync({ type: 'refresh' });
    emitBrokerEvent('broker:request-account-info');
  };
  const retryExecutedTrades = () => {
    dispatchBrokerExecutionHistory({ type: 'refresh' });
    emitBrokerEvent('broker:request-executed-trades', { priority: 'interactive' });
  };
  const [guestDirectory, dispatchGuestDirectory] = useReducer(
    guestDirectoryReducer<AuthUser>,
    undefined,
    () => {
      // Reuse the auth runtime's in-memory token-scoped snapshot on navigation.
      // This avoids an empty-directory render when a previous desk has already
      // fetched guest names; a cold cache uses stable group placeholders below.
      const cachedUsers = getCachedUsers();
      return cachedUsers
        ? { users: cachedUsers.filter((user) => user.role === 'guest'), status: 'ready' as const, error: '' }
        : createGuestDirectoryState<AuthUser>(showActiveTranches);
    }
  );
  const guestUsers = guestDirectory.users;
  const guestUsersLoading = guestDirectory.status === 'loading';
  const balanceRefreshing = isAdmin && balanceSync.status === 'refreshing';
  const executionHistoryBusy = shouldReadBrokerHistory &&
    (brokerExecutionHistory.status === 'refreshing' || executedTradesLoading);
  const showBalanceRefreshIndicator = useDelayedActivityVisibility(balanceRefreshing, {
    showDelayMs: WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS,
    minimumVisibleMs: ACTIVITY_INDICATOR_MIN_VISIBLE_MS
  });
  const showExecutionHistoryIndicator = useDelayedActivityVisibility(executionHistoryBusy, {
    showDelayMs: WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS,
    minimumVisibleMs: ACTIVITY_INDICATOR_MIN_VISIBLE_MS
  });
  const guestUsersRequestGeneration = useRef(0);
  const loadGuestUsers = () => {
    const requestId = ++guestUsersRequestGeneration.current;
    dispatchGuestDirectory({ type: 'request' });
    void listUsers()
      .then((users) => {
        if (guestUsersRequestGeneration.current !== requestId) return;
        dispatchGuestDirectory({
          type: 'success',
          users: users.filter((user) => user.role === 'guest')
        });
      })
      .catch((error) => {
        if (guestUsersRequestGeneration.current !== requestId) return;
        logSafeDiagnostic('warn', 'broker-data', error);
        dispatchGuestDirectory({
          type: 'failure',
          message: 'Could not load guest accounts.'
        });
      });
  };
  const retryGuestUsers = () => {
    if (guestDirectory.status === 'loading' || guestDirectory.status === 'refreshing') return;
    loadGuestUsers();
  };

  useEffect(() => {
    if (!isAdmin) return;
    dispatchBalanceSync({
      type: 'snapshot',
      loaded: state.brokerAccountInfo?.loaded === true,
      status: state.brokerAccountInfo?.status
    });
  }, [isAdmin, state.brokerAccountInfo?.loaded, state.brokerAccountInfo?.receivedAt, state.brokerAccountInfo?.status]);

  useEffect(() => {
    if (!isActive || !isAdmin) return;
    const removeRefreshingListener = addBrokerEventListener('broker:account-info-refreshing', () => {
      dispatchBalanceSync({ type: 'refresh' });
    });
    const removeAccountListener = addBrokerEventListener('broker:account-info', () => {
      dispatchBalanceSync({ type: 'success' });
    });
    const removeRefreshCompleteListener = addBrokerEventListener('broker:account-info-refresh-complete', () => {
      dispatchBalanceSync({ type: 'success' });
    });
    const removeAccountErrorListener = addBrokerEventListener('broker:account-info-error', () => {
      dispatchBalanceSync({ type: 'failure' });
    });
    dispatchBalanceSync({ type: 'refresh' });
    emitUiEvent('portfolio:page-data-demand', {
      view: 'BALANCE',
      trigger: 'navigation',
      resolve: (succeeded) => {
        if (!isActive) return;
        dispatchBalanceSync({ type: succeeded ? 'success' : 'failure' });
      }
    });
    return () => {
      removeRefreshingListener();
      removeAccountListener();
      removeRefreshCompleteListener();
      removeAccountErrorListener();
    };
  }, [isAdmin, isActive]);

  useEffect(() => {
    // Guests use their assigned portfolio snapshot and must not subscribe to
    // account-wide broker execution events or restore the administrator's history.
    if (!isActive || !shouldReadBrokerHistory) return;
    const removeTradesListener = addBrokerEventListener('broker:executed-trades', (trades) => {
      const mergedTrades = mergeBrokerExecutionHistory(
        brokerExecutionHistoryRef.current.trades,
        trades
      );
      dispatchBrokerExecutionHistory({ type: 'success', trades: mergedTrades });
    });
    const removeErrorListener = addBrokerEventListener('broker:executed-trades-error', () => {
      // Preserve the last good in-memory or saved snapshot; only mark it stale.
      dispatchBrokerExecutionHistory({ type: 'failure' });
    });
    const removeOrdersListener = addBrokerEventListener('broker:active-orders', () => {
      dispatchBrokerExecutionHistory({
        type: 'success',
        trades: brokerExecutionHistoryRef.current.trades
      });
    });
    // Keep one validated first-open execution request so a valid empty history is
    // distinguishable from a snapshot that has never loaded.
    if (!initialBrokerHistoryRequestStarted.current) {
      dispatchBrokerExecutionHistory({ type: 'refresh' });
      emitBrokerEvent('broker:request-executed-trades', { priority: 'interactive' });
      initialBrokerHistoryRequestStarted.current = true;
    }
    return () => {
      removeTradesListener();
      removeErrorListener();
      removeOrdersListener();
    };
  }, [isActive, shouldReadBrokerHistory]);

  // App startup may finish broker hydration before this lazily mounted desk has
  // installed its event listener. usePortfolio replays the current store snapshot
  // after subscribing; reconcile that snapshot into this reducer as well.
  useEffect(() => {
    if (!isActive || !shouldReadBrokerHistory) return;
    const currentTrades = state.brokerExecutedTrades;
    if (Array.isArray(currentTrades) && currentTrades.length > 0) {
      dispatchBrokerExecutionHistory({
        type: 'success',
        trades: mergeBrokerExecutionHistory(
          brokerExecutionHistoryRef.current.trades,
          currentTrades
        )
      });
    }
  }, [state.brokerExecutedTrades, shouldReadBrokerHistory, isActive]);

  useEffect(() => {
    if (!isActive || !showActiveTranches) return;
    loadGuestUsers();
    return () => {
      // Ignore a late response after the active-tranche desk unmounts.
      guestUsersRequestGeneration.current += 1;
    };
  }, [showActiveTranches, isActive]);

  const cashHoldings = state.cashHoldings || [];
  const positions = state.positions || {};
  const activeTrancheSource = useMemo(
    () => guestUserId
      ? state.guestPortfolioSnapshot?.tranches || []
      : getActiveTranchesFromTrades(executedTrades, state.brokerAccountInfo),
    [guestUserId, state.guestPortfolioSnapshot?.tranches, executedTrades, state.brokerAccountInfo]
  );
  const activeTrancheGuestAssignments = useMemo(
    () => guestUserId
      ? Object.fromEntries(activeTrancheSource.map((tranche) => [tranche.id, guestUserId]))
      : state.activeTrancheGuestAssignments || EMPTY_GUEST_ASSIGNMENTS,
    [guestUserId, activeTrancheSource, state.activeTrancheGuestAssignments]
  );
  const activeTrancheTypes = useMemo(
    () => guestUserId
      ? Object.fromEntries(activeTrancheSource.map((tranche) => [tranche.id, 'cash' as ActiveTrancheType]))
      : state.activeTrancheTypes || EMPTY_TRANCHE_TYPES,
    [guestUserId, activeTrancheSource, state.activeTrancheTypes]
  );
  const activeTrancheMixes = guestUserId ? EMPTY_TRANCHE_MIXES : state.activeTrancheMixes || EMPTY_TRANCHE_MIXES;
  const activeTranches = useMemo(() => activeTrancheSource.map((tranche) => {
    const latestPrice = getActiveTrancheMarketPrice(tranche, cashHoldings, positions);
    if (latestPrice === null || latestPrice === tranche.marketPrice) return tranche;
    return { ...tranche, marketPrice: latestPrice, marketValue: latestPrice * tranche.quantity };
  }), [activeTrancheSource, cashHoldings, positions]);
  const [expandedAllocationTranches, setExpandedAllocationTranches] = useState<Set<string>>(() => new Set());
  const [allocationDrafts, setAllocationDrafts] = useState<Record<string, ActiveTrancheAllocationDraft>>({});
  const [activeTranchesExpanded, setActiveTranchesExpanded] = useDeviceDisclosure('balance.active-tranches', true);
  const activeTranchePagination = useTablePagination('active-tranches', activeTranches.length, 10);
  const visibleActiveTranches = sliceTablePage(activeTranches, activeTranchePagination.currentPage, activeTranchePagination.pageSize);
  const guestHoldings = useMemo(() => guestUserId
    ? getGuestAssignedCashHoldings({
      guestId: guestUserId,
      activeTranches,
      assignments: activeTrancheGuestAssignments,
      types: activeTrancheTypes,
      mixes: activeTrancheMixes,
      cashHoldings
    })
    : [], [guestUserId, activeTranches, activeTrancheGuestAssignments, activeTrancheTypes, activeTrancheMixes, cashHoldings]);
  const holdings = isAdmin ? cashHoldings : guestHoldings;
  const guestAnalystTickerKey = guestUserId
    ? [...new Set(guestHoldings.map((holding) => holding.ticker.trim().toUpperCase()))].sort().join('|')
    : '';
  const [guestAnalystTargets, setGuestAnalystTargets] = useState<Record<string, GuestAnalystTarget>>({});

  useEffect(() => {
    if (!isActive) return;
    const tickers = guestAnalystTickerKey ? guestAnalystTickerKey.split('|').filter(Boolean) : [];
    if (!guestUserId || tickers.length === 0) {
      setGuestAnalystTargets({});
      return;
    }

    const controller = new AbortController();
    setGuestAnalystTargets((previous) => Object.fromEntries(
      tickers.map((ticker) => [ticker, previous[ticker] || { status: 'loading' }])
    ));

    void Promise.all(tickers.map(async (ticker) => {
      try {
        const data = await fetchYahooDeepStockData(ticker, false, controller.signal);
        const targetPrice = [data.analystTargets?.median, data.analystTargets?.mean, data.analystTargets?.high]
          .find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
        const rawAnalystCount = data.analystTargets?.numberOfAnalysts;
        const analystCount = typeof rawAnalystCount === 'number' && Number.isFinite(rawAnalystCount) && rawAnalystCount > 0
          ? rawAnalystCount
          : undefined;
        return [ticker, targetPrice
          ? { status: 'available' as const, targetPrice, ...(analystCount !== undefined ? { analystCount } : {}) }
          : { status: 'unavailable' as const }] as const;
      } catch {
        return controller.signal.aborted
          ? null
          : [ticker, { status: 'unavailable' as const }] as const;
      }
    })).then((results) => {
      if (controller.signal.aborted) return;
      setGuestAnalystTargets((previous) => {
        const next = { ...previous };
        results.forEach((result) => {
          if (result) next[result[0]] = result[1];
        });
        return next;
      });
    });

    return () => controller.abort();
  }, [guestUserId, guestAnalystTickerKey, isActive]);

  const guestStockCards = useMemo<GuestStockCardViewModel[]>(() => guestHoldings.map((holding) => {
    const valuation = getGuestHoldingValuation(holding);
    const relatedTranches = activeTranches
      .filter((tranche) => activeTrancheGuestAssignments?.[tranche.id] === guestUserId && tranche.ticker.toUpperCase() === holding.ticker)
      .map((tranche) => {
        const trancheType = activeTrancheTypes?.[tranche.id] || activeTrancheTypes?.[holding.ticker] || 'cash';
        const mix = normalizeActiveTrancheMix(
          tranche.quantity,
          activeTrancheMixes?.[tranche.id] || activeTrancheMixes?.[holding.ticker]
        );
        const assignedShares = getAssignableActiveTrancheCashQuantity(trancheType, tranche.quantity, mix);
        return { ...tranche, trancheType, mix, assignedShares };
      })
      .filter((tranche) => tranche.assignedShares > 0)
      .sort((a, b) => (b.purchasedAt ?? 0) - (a.purchasedAt ?? 0))
      .map((tranche) => ({
        id: tranche.id,
        purchasedAt: tranche.purchasedAt,
        assignedShares: tranche.assignedShares,
        averagePrice: tranche.averagePrice
      }));
    const analystTarget = guestAnalystTargets[holding.ticker] || { status: 'loading' as const };
    const upside = analystTarget.status === 'available' && analystTarget.targetPrice
      ? calculateTargetUpsidePercent(analystTarget.targetPrice, valuation.currentPrice ?? Number.NaN)
      : undefined;
    return { holding, valuation, relatedTranches, analystTarget, upside };
  }), [guestHoldings, activeTranches, activeTrancheGuestAssignments, activeTrancheTypes, activeTrancheMixes, guestUserId, guestAnalystTargets]);

  const setActiveTrancheType = useCallback((
    ticker: string,
    type: ActiveTrancheType,
    mix?: { cash: number; margin: number }
  ) => {
    emitBrokerEvent('broker:set-active-tranche-type', {
      ticker, type, ...(mix ? { mix } : {})
    });
  }, []);

  const positionIntegrityIssues = state.brokerAccountInfo?.positionIntegrityIssues?.length
    ? state.brokerAccountInfo.positionIntegrityIssues
    : state.brokerAccountInfo?.lastRefreshIssue?.positionIntegrityIssues || [];
  const positionIntegrityMessage = (code: string): string => {
    const messages: Record<string, string> = {
      negative_quantity_sign_unverified: 'Broker reported a negative position quantity; its long/short sign convention is unverified.',
      short_position_side_unverified: 'Broker position side indicates a short position; short valuation is not yet supported.',
      unrecognized_position_side: 'Broker position side is not recognized; the position was not applied.',
      short_execution_unsupported: 'A sell-short execution was detected; short positions are not yet supported.',
      short_cover_unsupported: 'A buy-to-cover execution was detected; short positions are not yet supported.',
      unmatched_sell_quantity: 'A sell execution exceeds the known long purchase history; short or incomplete history cannot be distinguished.',
      unknown_execution_side: 'An execution has an unknown side; its position effect cannot be safely classified.',
      invalid_execution: 'A broker execution has no verifiable instrument identifier.',
      invalid_broker_position: 'A broker position has invalid quantity or instrument details.'
    };
    return translateText(messages[code] || 'Some broker position data could not be classified safely.', getAppLanguage());
  };

  const { unpricedHoldingCount, pricedHoldingCount, stocksTotal } = useMemo(
    () => summarizeCashHoldings([...holdings]),
    [holdings]
  );
  const defaultActiveTrancheType = state.portfolioSettings?.defaultActiveTrancheType;
  const fundingSummary = useMemo(() => {
    let cashMarketValue = 0;
    let marginMarketValue = 0;
    let hasUnpricedActiveTranche = false;
    activeTranches.forEach((tranche) => {
      if (!Number.isFinite(tranche.quantity) || tranche.quantity < 0) {
        hasUnpricedActiveTranche = true;
        return;
      }
      if (tranche.quantity === 0) return;
      if (
        tranche.marketValue === null || !Number.isFinite(tranche.marketValue) ||
        tranche.marketValue <= 0
      ) {
        hasUnpricedActiveTranche = true;
        return;
      }
      const type = getActiveTrancheType(
        activeTrancheTypes,
        tranche.id,
        tranche.ticker,
        state.portfolioSettings?.defaultActiveTrancheType
      );
      const mix = normalizeActiveTrancheMix(
        tranche.quantity,
        activeTrancheMixes[tranche.id] || activeTrancheMixes[tranche.ticker]
      );
      const cashShares = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
      const marginShares = Math.max(0, tranche.quantity - cashShares);
      cashMarketValue += tranche.marketValue * cashShares / tranche.quantity;
      marginMarketValue += tranche.marketValue * marginShares / tranche.quantity;
    });
    const totalMarketValue = cashMarketValue + marginMarketValue;
    return !hasUnpricedActiveTranche && Number.isFinite(totalMarketValue) &&
      totalMarketValue > 0 && cashMarketValue > 0 && marginMarketValue > 0
      ? {
        cashPercent: cashMarketValue / totalMarketValue * 100,
        marginPercent: marginMarketValue / totalMarketValue * 100
      }
      : null;
  }, [activeTranches, activeTrancheTypes, activeTrancheMixes, state.portfolioSettings?.defaultActiveTrancheType]);

  const guestDirectoryPending = guestDirectory.status === 'loading' ||
    (guestDirectory.status === 'refreshing' && guestUsers.length === 0);
  const guestNames = useMemo(
    () => new Map(guestUsers.map((guest) => [guest.id, guest.name || ''])),
    [guestUsers]
  );
  const { displayHoldingGroups } = useMemo(
    () => buildCashHoldingDisplayGroups({
      isAdmin,
      guestNames,
      guestDirectoryPending,
      guestUnavailableLabel: translateText('Guest unavailable', getAppLanguage()),
      activeTranches,
      activeTrancheGuestAssignments,
      activeTrancheTypes,
      activeTrancheMixes,
      cashHoldings,
      holdings
    }),
    [isAdmin, guestNames, guestDirectoryPending, activeTranches, activeTrancheGuestAssignments,
      activeTrancheTypes, activeTrancheMixes, cashHoldings, holdings]
  );
  const displayHoldingRows = useMemo(
    () => displayHoldingGroups.flatMap((group) =>
      group.holdings.map((holding) => ({ group, holding }))
    ),
    [displayHoldingGroups]
  );
  const filteredDisplayHoldingRows = useMemo(
    () => isAdmin
      ? filterAndSortCashHoldingDisplayRows(displayHoldingRows, {
        searchQuery: holdingSearchQuery,
        unpricedOnly,
        sortKey: holdingSortKey,
        sortDirection: holdingSortDirection,
        pricedMarketValueTotal: stocksTotal,
        unpricedHoldingCount
      })
      : displayHoldingRows,
    [
      isAdmin, displayHoldingRows, holdingSearchQuery, unpricedOnly, holdingSortKey,
      holdingSortDirection, stocksTotal, unpricedHoldingCount
    ]
  );
  const cashHoldingsPagination = useTablePagination('cash-holdings', filteredDisplayHoldingRows.length, 10);
  const visibleDisplayTableRows = useMemo(() => {
    const pageRows = sliceTablePage(
      filteredDisplayHoldingRows,
      cashHoldingsPagination.currentPage,
      cashHoldingsPagination.pageSize
    );
    return pageRows.flatMap((item, index) => {
      const previous = pageRows[index - 1];
      return [
        ...(isAdmin && (!previous || previous.group.key !== item.group.key)
          ? [{ type: 'group' as const, key: 'group-' + item.group.key, label: item.group.label }]
          : []),
        { type: 'holding' as const, key: 'holding-' + item.group.key + '-' + item.holding.ticker, holding: item.holding }
      ];
    });
  }, [filteredDisplayHoldingRows, cashHoldingsPagination.currentPage, cashHoldingsPagination.pageSize, isAdmin]);
  const cashHoldingTableRows = useMemo<CashHoldingTableRenderRow[]>(() => visibleDisplayTableRows.map((row) => {
    if (row.type === 'group') return row;
    const holding = row.holding;
    const metrics = getCashHoldingDisplayMetrics(holding, stocksTotal, unpricedHoldingCount);
    const dailyChange = holding.quoteDetails?.change;
    const dailyPnl = holding.quoteDetails?.currency === 'USD' &&
      typeof dailyChange === 'number' && Number.isFinite(dailyChange)
      ? dailyChange * metrics.shares
      : null;
    const hasDailyPnl = dailyPnl !== null && Number.isFinite(dailyPnl);
    const hasTotalPnl = metrics.unrealizedPnl !== null;
    const analystTarget = guestAnalystTargets[holding.ticker.trim().toUpperCase()];
    const hasAnalystTarget = analystTarget?.status === 'available' &&
      typeof analystTarget.targetPrice === 'number' && Number.isFinite(analystTarget.targetPrice) &&
      analystTarget.targetPrice > 0;
    const relatedTranches = activeTranches
      .filter((tranche) => tranche.ticker.trim().toUpperCase() === holding.ticker.trim().toUpperCase())
      .map((tranche) => {
        const type = getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, defaultActiveTrancheType);
        const mix = normalizeActiveTrancheMix(tranche.quantity, activeTrancheMixes[tranche.id] || activeTrancheMixes[tranche.ticker]);
        const cashShares = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
        return { tranche, cashShares, marginShares: Math.max(0, tranche.quantity - cashShares) };
      });
    const quoteMeta = formatQuoteMetadata(holding, refreshIntervalMs);
    const hasChange = typeof holding.quoteDetails?.change === 'number' && Number.isFinite(holding.quoteDetails.change);
    const hasChangePercent = typeof holding.quoteDetails?.changePercent === 'number' && Number.isFinite(holding.quoteDetails?.changePercent);
    const direction: SentimentDirection = hasChange
      ? holding.quoteDetails!.change! > 0
        ? 'bullish'
        : holding.quoteDetails!.change! < 0
          ? 'bearish'
          : 'neutral'
      : 'unknown';
    const badgeText = hasChange && hasChangePercent
      ? `${holding.quoteDetails!.changePercent!.toFixed(2)}%`
      : sentimentLabel(direction);
    return {
      ...row, metrics, dailyPnl, hasDailyPnl, hasTotalPnl, analystTarget, hasAnalystTarget,
      relatedTranches, quoteMeta, direction, badgeText,
      hasAveragePrice: metrics.averagePrice !== null,
      hasMarketComparison: metrics.unrealizedPnl !== null && metrics.unrealizedPnlPercent !== null
    };
  }), [visibleDisplayTableRows, stocksTotal, unpricedHoldingCount, guestAnalystTargets, activeTranches,
    activeTrancheTypes, activeTrancheMixes, defaultActiveTrancheType, refreshIntervalMs]);
  const purchaseLotRows = useMemo<CashCushionPurchaseLotRowViewModel[]>(() => {
    const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
    const qty = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 4 });
    return visibleActiveTranches.map((tranche) => {
      const type = getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, defaultActiveTrancheType);
      const mix = normalizeActiveTrancheMix(tranche.quantity, activeTrancheMixes[tranche.id] || activeTrancheMixes[tranche.ticker]);
      const cashQuantity = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
      const assignedGuestId = activeTrancheGuestAssignments[tranche.id] || '';
      const draft = allocationDrafts[tranche.id];
      const editing = expandedAllocationTranches.has(tranche.id) && Boolean(draft);
      const initialDraft: ActiveTrancheAllocationDraft = {
        type,
        cash: String(type === 'cash' ? tranche.quantity : type === 'mix' ? mix.cash : 0),
        margin: String(type === 'margin' ? tranche.quantity : type === 'mix' ? mix.margin : 0),
        quantity: tranche.quantity,
        baseType: type,
        baseCash: mix.cash,
        baseMargin: mix.margin
      };
      const openEditor = () => {
        setAllocationDrafts((current) => ({ ...current, [tranche.id]: initialDraft }));
        setExpandedAllocationTranches(new Set([tranche.id]));
      };
      const closeEditor = () => {
        setAllocationDrafts((current) => {
          const next = { ...current };
          delete next[tranche.id];
          return next;
        });
        setExpandedAllocationTranches((current) => {
          const next = new Set(current);
          next.delete(tranche.id);
          return next;
        });
      };
      const chooseType = (nextType: ActiveTrancheType) => setAllocationDrafts((current) => {
        const base = current[tranche.id] || initialDraft;
        return { ...current, [tranche.id]: {
          ...base,
          type: nextType,
          cash: nextType === 'cash' ? String(tranche.quantity) : nextType === 'margin' ? '0' : base.cash,
          margin: nextType === 'margin' ? String(tranche.quantity) : nextType === 'cash' ? '0' : base.margin
        } };
      });
      const validMix = draft?.type === 'mix'
        ? validateActiveTrancheMixDraft(draft.cash, draft.margin, tranche.quantity)
        : null;
      const allocationChanged = Boolean(draft && (
        draft.baseType !== type || draft.baseCash !== mix.cash || draft.baseMargin !== mix.margin
      ));
      const error = draft && draft.quantity !== tranche.quantity
        ? translateText('Purchase lot quantity changed. Close and reopen this editor.', getAppLanguage())
        : allocationChanged
          ? translateText('Funding allocation changed. Close and reopen this editor before saving.', getAppLanguage())
          : draft?.type === 'mix' && !validMix
            ? translateText('Cash and margin shares must add up to {count}.', getAppLanguage()).replace('{count}', qty(tranche.quantity))
            : null;
      const canSave = Boolean(draft && draft.quantity === tranche.quantity && !allocationChanged && (draft.type !== 'mix' || validMix));
      const save = () => {
        const current = allocationDrafts[tranche.id];
        if (!current || current.quantity !== tranche.quantity ||
          current.baseType !== type || current.baseCash !== mix.cash || current.baseMargin !== mix.margin) return;
        if (current.type === 'mix') {
          const value = validateActiveTrancheMixDraft(current.cash, current.margin, tranche.quantity);
          if (!value) return;
          setActiveTrancheType(tranche.id, 'mix', value);
        } else {
          setActiveTrancheType(tranche.id, current.type);
        }
        closeEditor();
      };
      const fundingText = type === 'cash'
        ? translateText('Cash · {count} shares', getAppLanguage()).replace('{count}', qty(tranche.quantity))
        : type === 'margin'
          ? translateText('Margin · {count} shares', getAppLanguage()).replace('{count}', qty(tranche.quantity))
          : translateText('Split · {cash} cash / {margin} margin', getAppLanguage()).replace('{cash}', qty(mix.cash)).replace('{margin}', qty(mix.margin));
      const tone = type === 'cash' ? 'border-cyan-800/70 bg-cyan-950/40 text-cyan-300'
        : type === 'margin' ? 'border-amber-800/70 bg-amber-950/40 text-amber-300'
          : 'border-violet-800/70 bg-violet-950/40 text-violet-300';
      return {
        tranche, cashQuantity, assignedGuestId, draft, editing, validMix, error, canSave, fundingText, tone,
        editorId: 'funding-allocation-editor-' + tranche.id,
        onToggleEditor: editing ? closeEditor : openEditor,
        onChooseType: chooseType,
        onCashChange: (value: string) => setAllocationDrafts((current) => ({ ...current, [tranche.id]: { ...(current[tranche.id] || draft || initialDraft), cash: value } })),
        onMarginChange: (value: string) => setAllocationDrafts((current) => ({ ...current, [tranche.id]: { ...(current[tranche.id] || draft || initialDraft), margin: value } })),
        onSave: save,
        onCancel: closeEditor
      };
    });
  }, [visibleActiveTranches, activeTrancheTypes, activeTrancheMixes, defaultActiveTrancheType,
    activeTrancheGuestAssignments, allocationDrafts, expandedAllocationTranches, setActiveTrancheType]);
  const hasActiveHoldingFilters = holdingSearchQuery.trim().length > 0 ||
    unpricedOnly || holdingSortKey !== 'ticker' || holdingSortDirection !== 'asc';
  const resetHoldingFilters = () => {
    setHoldingSearchQuery('');
    setUnpricedOnly(false);
    setHoldingSortKey('ticker');
    setHoldingSortDirection('asc');
  };

  if (isAdmin && balanceSync.status === 'loading' && !balanceSync.hasSnapshot) {
    return <DeskLoading
      title={translateText('Preparing balance', getAppLanguage())}
      message={translateText('Loading the latest broker account snapshot…', getAppLanguage())}
      accent="cyan"
    />;
  }

  return (
    <div class="desk-page-content min-w-0">
      <style>{`
        @keyframes guest-stock-card-enter {
          from { opacity: 0; transform: translateY(6px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .guest-stock-card-enter {
          animation: guest-stock-card-enter 180ms ease-out both;
        }
        @media (prefers-reduced-motion: reduce) {
          .guest-stock-card-enter { animation: none; }
        }
      `}</style>
      <DeskPageHeader
        title={translateText(guestUserId ? 'MY STOCKS' : isAdmin ? 'Holdings' : 'BALANCE', getAppLanguage())}
        trailing={(showBalanceRefreshIndicator || showExecutionHistoryIndicator) && (
          <div class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 md:justify-end">
            <OperationActivityIndicator
              visible={showBalanceRefreshIndicator}
              label={translateText('Refreshing balance…', getAppLanguage())}
              ariaLabel={translateText('Refreshing balance…', getAppLanguage())}
              tone="cyan"
              size="inline"
            />
            <OperationActivityIndicator
              visible={showExecutionHistoryIndicator}
              label={translateText(
                brokerExecutionHistory.status === 'loading'
                  ? 'Loading TradeNet execution history…'
                  : 'Refreshing history…',
                getAppLanguage()
              )}
              ariaLabel={translateText(
                brokerExecutionHistory.status === 'loading'
                  ? 'Loading TradeNet execution history…'
                  : 'Refreshing TradeNet execution history…',
                getAppLanguage()
              )}
              tone="purple"
              size="inline"
            />
          </div>
        )}
      />

      {guestUserId && (
        <section data-testid="guest-assigned-holdings-readonly"
          aria-label={translateText('Assigned holdings', getAppLanguage())}
          class="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-700 bg-slate-950/50 px-3 py-2.5">
          <span class="min-w-0 text-xs font-semibold text-slate-200">{translateText('Assigned holdings', getAppLanguage())}</span>
          <span class="shrink-0 rounded-full border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10px] font-bold text-slate-300">{translateText('Read-only', getAppLanguage())}</span>
        </section>
      )}
      {guestUserId && guestHoldings.length > 1 && (
        <GuestPortfolioOverview holdings={guestHoldings} />
      )}

      {isAdmin && (balanceSync.status === 'stale' || balanceSync.status === 'error') && (
        <div role="alert" aria-live="polite" class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between">
          <span>{balanceSync.hasSnapshot
            ? translateText('Balance refresh failed. Showing the last saved broker snapshot.', getAppLanguage())
            : translateText('Unable to load the broker balance. Please retry.', getAppLanguage())}</span>
          <button type="button" onClick={retryBalance} aria-label={translateText('Retry balance refresh', getAppLanguage())} class="self-start inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 sm:self-auto">{translateText('Retry', getAppLanguage())}</button>
        </div>
      )}

      {isAdmin && positionIntegrityIssues.length > 0 && (
        <div role="alert" aria-live="polite" class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200">
          <div class="font-semibold">{translateText('Some broker positions need review', getAppLanguage())}</div>
          <p>{translateText('The app retained the last accepted tracked values and did not guess long/short direction from unverified broker data.', getAppLanguage())}</p>
          <ul class="list-disc space-y-1 pl-5">
            {positionIntegrityIssues.map((issue, index) => (
              <li key={`${issue.ticker}-${issue.code}-${issue.source}-${index}`}>
                <span class="font-semibold">{issue.ticker || translateText('Unknown instrument', getAppLanguage())}:</span> {positionIntegrityMessage(issue.code)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {shouldReadBrokerHistory && (brokerExecutionHistory.status === 'stale' || brokerExecutionHistory.status === 'error') && (
        <div
          role="alert"
          aria-live="polite"
          class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between"
        >
          <span>
            {translateText(brokerExecutionHistory.status === 'stale'
              ? 'TradeNet refresh failed. Showing saved history, which may be out of date.'
              : 'Unable to load TradeNet history. Please retry.', getAppLanguage())}
          </span>
          <button
            type="button"
            onClick={retryExecutedTrades}
            aria-label={translateText('Retry TradeNet history', getAppLanguage())}
            class="self-start inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 sm:self-auto"
          >{translateText('Retry', getAppLanguage())}</button>
        </div>
      )}

      {isAdmin && unpricedHoldingCount > 0 && (
        <div role="status" class="flex flex-col gap-1 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <span class="font-semibold">{translateText('Unpriced holdings', getAppLanguage())}: {unpricedHoldingCount}</span>
            <p class="mt-0.5">{translateText('Their market value and allocation are unavailable until a valid quote is received.', getAppLanguage())}</p>
          </div>
          <button
            type="button"
            aria-pressed={unpricedOnly}
            onClick={() => {
              setUnpricedOnly((current) => !current);
              cashHoldingsPagination.setPage(1);
            }}
            class="inline-flex min-h-11 shrink-0 items-center justify-center rounded border border-amber-700/70 px-3 py-2 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300"
          >
            {translateText(unpricedOnly ? 'Show all holdings' : 'Show unpriced holdings', getAppLanguage())}
          </button>
        </div>
      )}

      {isAdmin && <CashCushionHoldingsSummary
        holdings={holdings} pricedHoldingCount={pricedHoldingCount} unpricedHoldingCount={unpricedHoldingCount}
        stocksTotal={stocksTotal} balanceSync={balanceSync} fundingSummary={fundingSummary}
        showActiveTranches={showActiveTranches} brokerExecutionHistory={brokerExecutionHistory}
        executedTradesCount={executedTrades.length} activeTrancheCount={activeTranches.length}
      />}

      <div class="space-y-2">
        {guestUserId ? (
          <CashCushionGuestStocks
            guestCards={guestStockCards}
            hasGuestPortfolioSnapshot={Boolean(state.guestPortfolioSnapshot)}
            guestSyncStatus={guestSyncStatus}
            refreshIntervalMs={refreshIntervalMs}
            isAdmin={isAdmin}
          />
        ) : (
          <CashCushionHoldingsTable
            isAdmin={isAdmin} guestUserId={guestUserId} holdings={holdings}
            displayHoldingRows={displayHoldingRows} filteredDisplayHoldingRows={filteredDisplayHoldingRows}
            visibleDisplayTableRows={cashHoldingTableRows} cashHoldingsPagination={cashHoldingsPagination}
            holdingSearchInputRef={holdingSearchInputRef} holdingSearchQuery={holdingSearchQuery}
            holdingSortKey={holdingSortKey} holdingSortDirection={holdingSortDirection} unpricedOnly={unpricedOnly}
            hasActiveHoldingFilters={hasActiveHoldingFilters} stocksTotal={stocksTotal}
            pricedHoldingCount={pricedHoldingCount} unpricedHoldingCount={unpricedHoldingCount}
            marketDepthAvailable={marketDepthAvailable}
            onSearchQueryChange={(value) => setHoldingSearchQuery(value)}
            onSortKeyChange={(value) => setHoldingSortKey(value)}
            onToggleSortDirection={() => setHoldingSortDirection((current) => current === 'asc' ? 'desc' : 'asc')}
            onToggleUnpricedOnly={() => setUnpricedOnly((current) => !current)}
            onResetFilters={resetHoldingFilters}
            onMarketDepthRequest={(ticker) => emitUiEvent('market:depth-request', { ticker })}
          />
        )}

        {isAdmin && !guestUserId && (reversibleBalanceAdjustments.length > 0 || balanceAdjustmentNotice) && (
          <section
            class="mt-4 space-y-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3"
            aria-labelledby="balanceAdjustmentHistoryHeading"
          >
            <div class="space-y-1">
              <h3 id="balanceAdjustmentHistoryHeading" class="text-sm font-black uppercase tracking-wide text-cyan-300">
                {translateText('Recent balance adjustments', getAppLanguage())}
              </h3>
              <p class="text-[11px] text-slate-400">
                {translateText('Review and reverse eligible manual cash or margin adjustments.', getAppLanguage())}
              </p>
              <p class="text-[10px] text-slate-500">
                {translateText('A reversal appends an immutable correction event. It is blocked when available cash or debt has already been used.', getAppLanguage())}
              </p>
            </div>
            {balanceAdjustmentNotice && (
              <p role="status" aria-live="polite" class="rounded border border-slate-700 bg-slate-900/70 px-3 py-2 text-xs text-cyan-200">
                {translateText(balanceAdjustmentNotice, getAppLanguage())}
              </p>
            )}
            {reversibleBalanceAdjustments.map((event) => {
              const label = event.type === 'cash.adjustment' ? 'Cash adjustment' : 'Margin adjustment';
              const cashDelta = typeof event.cashDelta === 'number' ? event.cashDelta : null;
              const debtDelta = typeof event.marginDebtDelta === 'number' ? event.marginDebtDelta : null;
              const recordedAt = new Date(event.recordedAt).toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US');
              const reasonId = `balance-adjustment-reason-${event.id}`;
              return (
                <article
                  key={event.id}
                  data-balance-adjustment-event-id={event.id}
                  class="space-y-2 rounded border border-slate-800 px-3 py-2"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <strong class="text-xs text-slate-200">{translateText(label, getAppLanguage())}</strong>
                    <span class="text-[10px] text-slate-500">{recordedAt}</span>
                  </div>
                  <div class="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-slate-300">
                    {cashDelta !== null && (
                      <span>{translateText('Cash change', getAppLanguage())}: {formatUSD(cashDelta)}</span>
                    )}
                    {debtDelta !== null && (
                      <span>{translateText('Margin debt change', getAppLanguage())}: {formatUSD(debtDelta)}</span>
                    )}
                  </div>
                  {event.note && <p class="text-[10px] text-slate-500">{event.note}</p>}
                  <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <label class="flex-1 space-y-1 text-[10px] text-slate-400" for={reasonId}>
                      <span>{translateText('Reason for reversal', getAppLanguage())}</span>
                      <input
                        id={reasonId}
                        type="text"
                        maxLength={500}
                        value={balanceAdjustmentReasons[event.id] || ''}
                        onInput={(inputEvent) => setBalanceAdjustmentReasons((current) => ({
                          ...current,
                          [event.id]: inputEvent.currentTarget.value
                        }))}
                        placeholder={translateText('Enter why this adjustment should be reversed', getAppLanguage())}
                        class="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                       {...nonAuthTextFieldProps}/>
                    </label>
                    {pendingBalanceAdjustmentId === event.id ? (
                      <div class="flex flex-col gap-2 rounded border border-amber-800/50 bg-amber-950/20 p-2 sm:flex-row sm:items-center" role="group" aria-label={translateText('Confirm balance reversal', getAppLanguage())}>
                        <span class="flex-1 text-[10px] text-amber-100">
                          {translateText('Confirm this balance change. The original event remains in history.', getAppLanguage())}
                        </span>
                        <button
                          type="button"
                          onClick={() => submitBalanceAdjustmentReversal(event.id)}
                          class="rounded border border-amber-700 px-3 py-2 text-xs font-bold text-amber-100 hover:bg-amber-900/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300"
                        >
                          {translateText('Confirm reversal', getAppLanguage())}
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingBalanceAdjustmentId(null)}
                          class="rounded border border-slate-700 px-3 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-300"
                        >
                          {translateText('Cancel', getAppLanguage())}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={!(balanceAdjustmentReasons[event.id] || '').trim()}
                        onClick={() => setPendingBalanceAdjustmentId(event.id)}
                        class="rounded border border-amber-800/70 px-3 py-2 text-xs font-bold text-amber-200 hover:bg-amber-950/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {translateText('Review reversal', getAppLanguage())}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        )}

        {showActiveTranches && <CashCushionPurchaseLots
          activeTranches={activeTranches}
          rows={purchaseLotRows}
          activeTranchePagination={activeTranchePagination}
          activeTranchesExpanded={activeTranchesExpanded}
          onToggleExpanded={() => setActiveTranchesExpanded(!activeTranchesExpanded)}
          brokerAccountStatus={state.brokerAccountInfo?.status}
          brokerAccountLoaded={state.brokerAccountInfo?.loaded === true}
          executedTradesCount={executedTrades.length}
          guestUsers={guestUsers}
          guestUsersLoading={guestUsersLoading}
          guestDirectoryStatus={guestDirectory.status}
          guestDirectoryError={guestDirectory.error}
          onRetryGuestUsers={retryGuestUsers}
          onAssignGuest={(trancheId, guestId) => emitBrokerEvent('broker:assign-active-tranche-guest', { trancheId, guestId })}
        />}
      </div>
    </div>
  );
}
