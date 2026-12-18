import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { useState, useEffect, useReducer, useRef, useMemo } from 'preact/hooks';
import { useDeviceDisclosure } from '../ui/useDeviceDisclosure';
import { portfolioStore, usePortfolioSelector } from '../store/portfolioStore';
import { formatUSD, formatQuoteMetadata, formatQuoteProviderName } from '../utils/formatters';
import { sentimentLabel, SentimentDirection, calculateTargetUpsidePercent } from '../features/quotes/sentiment';
import type { ActiveTrancheMix, ActiveTrancheType, QuoteDetails } from '../types/portfolio';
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
import { InfoTooltip } from './InfoTooltip';
import { QuoteVolumeBadge } from './QuoteVolumeBadge';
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
  validateActiveTrancheMixDraft
} from '../features/cash/cashCushionModel';
import { DeskLoading } from './DeskLoading';
import { TableScrollRegion } from './TableScrollRegion';
import { TablePagination } from './TablePagination';
import { SearchClearButton } from './SearchClearButton';
import { DeskPageHeader } from './DeskPageHeader';
import { OperationActivityIndicator } from './OperationActivityIndicator';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';

const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

const BADGE_STYLES: Record<string, string> = {
  bullish: 'border-emerald-800 bg-emerald-950/50 text-emerald-300',
  bearish: 'border-rose-800 bg-rose-950/50 text-rose-300',
  neutral: 'border-slate-700 bg-slate-900 text-slate-300',
  unknown: 'border-slate-800 bg-slate-950 text-slate-500'
};
const EMPTY_TRANCHE_MIXES: Record<string, ActiveTrancheMix> = {};
const EMPTY_TRANCHE_TYPES: Record<string, ActiveTrancheType> = {};
const EMPTY_GUEST_ASSIGNMENTS: Record<string, string> = {};

type GuestAnalystTarget = {
  status: 'loading' | 'available' | 'unavailable';
  targetPrice?: number;
  analystCount?: number;
};

type ActiveTrancheAllocationDraft = {
  type: ActiveTrancheType;
  cash: string;
  margin: string;
  quantity: number;
  baseType: ActiveTrancheType;
  baseCash: number;
  baseMargin: number;
};

function renderDailyQuoteSubtext(details?: QuoteDetails | null) {
  if (!details || typeof details !== 'object') return null;
  const hasChange = Number.isFinite(details.change) && Number.isFinite(details.changePercent);
  const hasRange = Number.isFinite(details.high) && Number.isFinite(details.low);
  if (!hasChange && !hasRange) return null;

  const parts: string[] = [];
  let colorClass = 'text-slate-400';

  if (hasChange && details.change !== undefined && details.changePercent !== undefined) {
    const sign = details.change >= 0 ? '+' : '−';
    parts.push(
      `${sign}${formatUSD(Math.abs(details.change))}`
    );
    colorClass =
      details.change > 0
        ? 'text-emerald-400'
        : details.change < 0
          ? 'text-rose-400'
          : 'text-slate-400';
  }

  if (hasRange) {
    parts.push(`${translateText('High', getAppLanguage())} ${formatUSD(details.high)} / ${translateText('Low', getAppLanguage())} ${formatUSD(details.low)}`);
  }

  return (
    <span class={`mt-0.5 block text-[10px] font-normal tabular-nums ${colorClass}`}>
      {translateText('Day:', getAppLanguage())} {parts.join(' · ')}
    </span>
  );
}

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
  const [expandedAllocationTranches, setExpandedAllocationTranches] = useState<Set<string>>(() => new Set());
  // Keep allocation edits local until the user explicitly saves them.
  const [allocationDrafts, setAllocationDrafts] = useState<Record<string, ActiveTrancheAllocationDraft>>({});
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
  const activeTranchePagination = useTablePagination('active-tranches', activeTranches.length, 10);
  const visibleActiveTranches = sliceTablePage(
    activeTranches,
    activeTranchePagination.currentPage,
    activeTranchePagination.pageSize
  );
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

  const setActiveTrancheType = (
    ticker: string,
    type: ActiveTrancheType,
    mix?: { cash: number; margin: number }
  ) => {
    emitBrokerEvent('broker:set-active-tranche-type', {
      ticker, type, ...(mix ? { mix } : {})
    });
  };

  const [activeTranchesExpanded, setActiveTranchesExpanded] = useDeviceDisclosure('balance.active-tranches', true);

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
  const hasActiveHoldingFilters = holdingSearchQuery.trim().length > 0 ||
    unpricedOnly || holdingSortKey !== 'ticker' || holdingSortDirection !== 'asc';
  const resetHoldingFilters = () => {
    setHoldingSearchQuery('');
    setUnpricedOnly(false);
    setHoldingSortKey('ticker');
    setHoldingSortDirection('asc');
    cashHoldingsPagination.setPage(1);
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

      {isAdmin && (
        <section aria-label={translateText('Holdings summary', getAppLanguage())} class="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
          <article class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5">
            <div class="flex items-center gap-1">
              <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{translateText('Cash holdings market value', getAppLanguage())}</p>
              {holdings.length > 0 && pricedHoldingCount > 0 && unpricedHoldingCount === 0 && balanceSync.hasSnapshot && (
                <InfoTooltip label={translateText('Cash holdings market value', getAppLanguage())}>{translateText('Based on priced cash holdings.', getAppLanguage())}</InfoTooltip>
              )}
            </div>
            <p class="mt-1 text-xl font-black tabular-nums text-white">
              {holdings.length > 0 && pricedHoldingCount > 0
                ? (unpricedHoldingCount > 0 ? '≥' : '') + formatUSD(stocksTotal)
                : '—'}
            </p>
            <p class="mt-0.5 text-[10px] text-slate-500">
              {holdings.length === 0
                ? translateText('No cash holdings are currently tracked.', getAppLanguage())
                : unpricedHoldingCount > 0
                  ? translateText('Priced holdings only; some quotes are unavailable.', getAppLanguage())
                  : !balanceSync.hasSnapshot
                  ? translateText('Holdings data is unavailable.', getAppLanguage())
                  : ''}
            </p>
          </article>
          <article class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5">
            <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{translateText('Cash holdings', getAppLanguage())}</p>
            <p class="mt-1 text-xl font-black tabular-nums text-white">{balanceSync.hasSnapshot ? holdings.length.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US') : '—'}</p>
            <p class="mt-0.5 text-[10px] text-slate-500">
              {balanceSync.status === 'stale'
                ? translateText('Last saved broker holdings; latest refresh failed.', getAppLanguage())
                : balanceSync.hasSnapshot
                  ? translateText('Tracked holding records', getAppLanguage())
                  : translateText('Holdings data is unavailable.', getAppLanguage())}
            </p>
          </article>
          {fundingSummary && (
            <article class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 sm:col-span-2 xl:col-span-3">
              <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{translateText('Funding', getAppLanguage())}</p>
                <p class="font-mono text-[11px] tabular-nums text-slate-300">
                  {translateText('Cash', getAppLanguage())} {fundingSummary.cashPercent.toFixed(1)}%
                  <span class="px-1.5 text-slate-600" aria-hidden="true">/</span>
                  {translateText('Margin', getAppLanguage())} {fundingSummary.marginPercent.toFixed(1)}%
                </p>
              </div>
              <svg viewBox="0 0 100 8" preserveAspectRatio="none" class="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-slate-800"
                role="img"
                aria-label={
                  translateText('Funding', getAppLanguage()) + ': ' +
                  translateText('Cash', getAppLanguage()) + ' ' + fundingSummary.cashPercent.toFixed(1) + '%, ' +
                  translateText('Margin', getAppLanguage()) + ' ' + fundingSummary.marginPercent.toFixed(1) + '%'
                }>
                <rect x="0" y="0" width={fundingSummary.cashPercent} height="8" class="fill-cyan-400" />
                <rect x={fundingSummary.cashPercent} y="0" width={fundingSummary.marginPercent} height="8" class="fill-amber-400" />
              </svg>
            </article>
          )}
          {showActiveTranches && (
            <article class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5">
              <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{translateText('Open purchase lots', getAppLanguage())}</p>
              <p class="mt-1 text-xl font-black tabular-nums text-white">
                {brokerExecutionHistory.status === 'loading' || (brokerExecutionHistory.status === 'error' && executedTrades.length === 0)
                  ? '—'
                  : activeTranches.length.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')}
              </p>
              <p class="mt-0.5 text-[10px] text-slate-500">
                {brokerExecutionHistory.status === 'stale'
                  ? translateText('Last saved trade history; latest refresh failed.', getAppLanguage())
                  : brokerExecutionHistory.status === 'loading'
                    ? translateText('Loading purchase history…', getAppLanguage())
                    : brokerExecutionHistory.status === 'error'
                      ? translateText('Purchase history is unavailable.', getAppLanguage())
                      : translateText('From individual purchase records.', getAppLanguage())}
              </p>
            </article>
          )}
        </section>
      )}

      <div class="space-y-2">
        {guestUserId ? (
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-2" aria-label={translateText('Your active stock cards', getAppLanguage())}>
            {guestHoldings.length === 0 ? (
              <div class="col-span-full rounded-lg border border-dashed border-slate-700 p-6 text-center text-sm text-slate-400" role={guestSyncStatus.status === 'error' ? 'alert' : 'status'} aria-live="polite">
                {!state.guestPortfolioSnapshot ? (
                  <>
                    <p class="font-semibold text-slate-200">{translateText(guestSyncStatus.status === 'error' ? 'Unable to load My Stocks.' : 'Checking your stocks…', getAppLanguage())}</p>
                    <p class="mt-2 text-xs leading-relaxed text-slate-500">{translateText(guestSyncStatus.status === 'error' ? 'Your stock list is temporarily unavailable. The next automatic update will retry.' : 'Your stock list is loading.', getAppLanguage())}</p>
                  </>
                ) : (
                  <>
                    <p class="font-semibold text-slate-200">{translateText('You do not have any stocks yet.', getAppLanguage())}</p>
                    <p class="mt-2 text-xs leading-relaxed text-slate-500">{translateText('Your stocks will appear here when your portfolio is updated.', getAppLanguage())}</p>
                  </>
                )}
              </div>
            ) : guestHoldings.map((holding) => {
              const {
                shares,
                currentPrice: price,
                marketValue,
                averagePrice,
                unrealizedPnl: pnl,
                unrealizedPnlPercent: pnlPercent
              } = getGuestHoldingValuation(holding);
              const hasMarketPrice = price !== null;
              const hasCost = averagePrice !== null;
              const change = holding.quoteDetails?.changePercent;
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
                .sort((a, b) => (b.purchasedAt ?? 0) - (a.purchasedAt ?? 0));

              return (
                <article
                  key={holding.ticker}
                  class={'guest-stock-card-enter rounded-xl border border-slate-800 bg-slate-950/60 p-3 shadow-sm ' + (guestHoldings.length === 1 ? 'sm:col-span-2 sm:mx-auto sm:w-full sm:max-w-2xl' : '')}
                >
                  <div class="flex items-start justify-between gap-3">
                    <div>
                      <div class="flex items-center gap-2">
                        <h3 class="text-lg font-black tracking-wide text-cyan-300">{holding.ticker}</h3>
                      </div>
                    </div>
                    <div class="flex flex-wrap items-center justify-end gap-1.5">
                      {Number.isFinite(change) && <span class={`rounded-full border px-2 py-1 text-[10px] font-bold ${Number(change) >= 0 ? 'border-emerald-900 bg-emerald-950/40 text-emerald-300' : 'border-rose-900 bg-rose-950/40 text-rose-300'}`}>{Number(change) > 0 ? '+' : ''}{Number(change).toFixed(2)}%</span>}
                      <QuoteVolumeBadge volumeValue={holding.quoteDetails?.volumeValue} currency={holding.quoteDetails?.currency} lastTradeTime={holding.quoteDetails?.lastTradeTime} serverTime={holding.quoteDetails?.serverTime} isAdmin={isAdmin} />
                    </div>
                  </div>
                  <div class="instrument-target-section guest-stock-value-section mt-3">
                    <div class="instrument-target-segment guest-stock-market-value">
                      <div>
                        <p class="instrument-target-label">{translateText('Current market value', getAppLanguage())}</p>
                        <p class="mt-1 text-2xl font-black tabular-nums text-white">{marketValue !== null ? formatUSD(marketValue) : '—'}</p>
                        {!hasMarketPrice && <p class="mt-1 text-[10px] leading-relaxed text-amber-300" role="status">{translateText('Market quote unavailable. Market value and unrealized P/L will appear when a valid quote is received.', getAppLanguage())}</p>}
                        {renderDailyQuoteSubtext(holding.quoteDetails)}
                        <p class="mt-1 text-[11px] text-slate-400">{isAdmin ? formatQuoteMetadata(holding, refreshIntervalMs) : formatQuoteProviderName(holding)}</p>
                      </div>
                    </div>
                    {(() => {
                      const analystTarget = guestAnalystTargets[holding.ticker] || { status: 'loading' as const };
                      const upside = analystTarget.status === 'available' && analystTarget.targetPrice
                        ? calculateTargetUpsidePercent(analystTarget.targetPrice, price ?? Number.NaN)
                        : undefined;
                      return (
                        <div class="instrument-target-segment guest-stock-analyst-target">
                          <div class="min-w-0">
                            <div class="flex items-center justify-between gap-2">
                              <p class="instrument-target-label">{translateText('Analyst target', getAppLanguage())}</p>
                              <span class="text-[10px] font-semibold text-slate-400">Yahoo</span>
                            </div>
                            {analystTarget.status === 'available' && analystTarget.targetPrice ? (
                              <>
                                <div class="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                  <strong class="instrument-target-value">{formatUSD(analystTarget.targetPrice)}</strong>
                                  <span class={"instrument-target-return " + (upside === undefined ? 'text-slate-400' : upside > 0 ? 'text-emerald-400' : upside < 0 ? 'text-rose-400' : 'text-slate-400')}>
                                    {upside === undefined
                                      ? translateText('Current price unavailable', getAppLanguage())
                                      : upside > 0
                                        ? '+' + upside.toFixed(1) + '% ' + translateText('upside to target', getAppLanguage())
                                        : upside < 0
                                          ? Math.abs(upside).toFixed(1) + '% ' + translateText('below current price', getAppLanguage())
                                          : translateText('At current price', getAppLanguage())}
                                  </span>
                                </div>
                                {typeof analystTarget.analystCount === 'number' && Number.isFinite(analystTarget.analystCount) && analystTarget.analystCount > 0 && (
                                  <p class="mt-1 text-[11px] text-slate-400">{translateText('Analysts', getAppLanguage())}: {analystTarget.analystCount.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')}</p>
                                )}
                              </>
                            ) : (
                              <p class="mt-1 text-xs font-semibold text-slate-400">
                                {analystTarget.status === 'loading' ? translateText('Loading analyst target…', getAppLanguage()) : translateText('Analyst target unavailable', getAppLanguage())}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                  <div class="guest-stock-metrics-grid mt-3 grid grid-cols-2 gap-2.5 border-t border-slate-800 pt-3">
                    <div><p class="text-[10px] text-slate-500">{translateText('Total shares', getAppLanguage())}</p><p class="mt-1 font-mono text-lg font-bold text-slate-200">{shares.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 })}</p></div>
                    <div><p class="text-[10px] text-slate-500">{translateText('Price · share', getAppLanguage())}</p><p class="mt-1 font-mono text-sm font-bold text-emerald-300">{price !== null ? formatUSD(price) : '—'}</p></div>
                    <div><p class="text-[10px] text-slate-500">{translateText('Avg. entry', getAppLanguage())}</p><p class="mt-1 font-mono text-sm text-slate-300">{hasCost ? formatUSD(averagePrice) : '—'}</p></div>
                    <div><p class="text-[10px] text-slate-500">{translateText('Unrealized P/L', getAppLanguage())}</p><p class={`mt-1 font-mono text-sm font-bold ${pnl === null ? 'text-slate-500' : pnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>{pnl === null ? '—' : `${pnl >= 0 ? '+' : '−'}${formatUSD(Math.abs(pnl))}`}{pnlPercent !== null ? <span class="block text-[10px] font-normal">{pnlPercent >= 0 ? '+' : ''}{pnlPercent.toFixed(2)}%</span> : null}</p></div>
                  </div>
                  <div class="mt-3 border-t border-slate-800 pt-2">
                    {relatedTranches.length === 0 ? (
                      <p class="text-[10px] text-slate-500">{translateText('No active tranche details available.', getAppLanguage())}</p>
                    ) : (
                      <details class="guest-tranche-details">
                        <summary class="flex min-h-11 list-none cursor-pointer items-center justify-between gap-2 rounded px-1 py-1 text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
                          <span class="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-300">{relatedTranches.length} {relatedTranches.length === 1 ? translateText('tranche', getAppLanguage()) : translateText('tranches', getAppLanguage())}</span>
                          <span class="text-cyan-300">{translateText('Details', getAppLanguage())} <span class="details-symbol" aria-hidden="true">⌄</span></span>
                        </summary>
                        <div class="mt-2 space-y-2">
                          {relatedTranches.map((tranche) => {
                            const trancheDate = tranche.purchasedAt !== null
                              ? new Date(tranche.purchasedAt).toLocaleDateString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')
                              : translateText('Date unavailable', getAppLanguage());
                            return (
                              <div key={tranche.id} class="rounded-lg border border-slate-800/80 bg-slate-900/60 p-2.5">
                                <div class="flex flex-wrap items-center justify-between gap-2">
                                  <span class="text-[10px] font-semibold text-slate-200">{trancheDate}</span>
                                </div>
                                <div class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5">
                                  <div><p class="text-[11px] text-slate-400">Shares</p><p class="font-mono text-[11px] font-semibold text-slate-200">{tranche.assignedShares.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 })}</p></div>
                                  <div><p class="text-[11px] text-slate-400">Entry price</p><p class="font-mono text-[11px] text-slate-200">{tranche.averagePrice !== null ? formatUSD(tranche.averagePrice) : '—'}</p></div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </details>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <>
            {isAdmin && (
              <section class="space-y-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3" aria-label={translateText('Holdings controls', getAppLanguage())}>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(10rem,0.7fr)_auto_auto]">
                  <div class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    <label htmlFor="cashCushionHoldingSearch">{translateText('Search holdings', getAppLanguage())}</label>
                    <div class="relative">
                      <input
                        id="cashCushionHoldingSearch"
                        ref={holdingSearchInputRef}
                        type="search"
                        value={holdingSearchQuery}
                        aria-label={translateText('Search holdings', getAppLanguage())}
                        placeholder={translateText('Search by ticker', getAppLanguage())}
                        onInput={(event) => {
                          setHoldingSearchQuery((event.currentTarget as HTMLInputElement).value);
                          cashHoldingsPagination.setPage(1);
                        }}
                        class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-3 pr-9 text-xs font-normal normal-case tracking-normal text-slate-100 placeholder:text-slate-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                       {...nonAuthTextFieldProps}/>
                      <SearchClearButton
                        value={holdingSearchQuery}
                        inputRef={holdingSearchInputRef}
                        onClear={() => {
                          setHoldingSearchQuery('');
                          cashHoldingsPagination.setPage(1);
                        }}
                      />
                    </div>
                  </div>
                  <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    {translateText('Sort by', getAppLanguage())}
                    <select
                      value={holdingSortKey}
                      aria-label={translateText('Sort by', getAppLanguage())}
                      onChange={(event) => {
                        setHoldingSortKey((event.currentTarget as HTMLSelectElement).value as CashHoldingSortKey);
                        cashHoldingsPagination.setPage(1);
                      }}
                      class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-3 text-xs font-normal normal-case tracking-normal text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                     {...nonAuthFieldProps}>
                      <option value="ticker">{translateText('Ticker', getAppLanguage())}</option>
                      <option value="marketValue">{translateText('Market Value', getAppLanguage())}</option>
                      <option value="unrealizedPnl">{translateText('Unrealized P/L', getAppLanguage())}</option>
                      <option value="allocation">{translateText('Allocation', getAppLanguage())}</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    aria-label={translateText(holdingSortDirection === 'asc' ? 'Sort descending' : 'Sort ascending', getAppLanguage())}
                    title={translateText(holdingSortDirection === 'asc' ? 'Sort descending' : 'Sort ascending', getAppLanguage())}
                    onClick={() => {
                      setHoldingSortDirection((current) => current === 'asc' ? 'desc' : 'asc');
                      cashHoldingsPagination.setPage(1);
                    }}
                    class="inline-flex min-h-11 items-center justify-center gap-2 self-end rounded border border-slate-700 px-3 text-xs font-semibold text-slate-200 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                  >
                    <span aria-hidden="true">{holdingSortDirection === 'asc' ? '↑' : '↓'}</span>
                    {translateText(holdingSortDirection === 'asc' ? 'Ascending' : 'Descending', getAppLanguage())}
                  </button>
                  <button
                    type="button"
                    aria-pressed={unpricedOnly}
                    onClick={() => {
                      setUnpricedOnly((current) => !current);
                      cashHoldingsPagination.setPage(1);
                    }}
                    class={'inline-flex min-h-11 items-center justify-center rounded border px-3 text-xs font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ' + (unpricedOnly
                      ? 'border-amber-700/70 bg-amber-950/30 text-amber-200'
                      : 'border-slate-700 text-slate-300 hover:bg-slate-800')}
                  >
                    {translateText('Unpriced only', getAppLanguage())}
                  </button>
                </div>
                <div class="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
                  <span>{translateText('{count} of {total} holding rows', getAppLanguage())
                    .replace('{count}', filteredDisplayHoldingRows.length.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US'))
                    .replace('{total}', displayHoldingRows.length.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US'))}</span>
                  {hasActiveHoldingFilters && (
                    <button
                      type="button"
                      onClick={resetHoldingFilters}
                      class="min-h-9 rounded border border-slate-700 px-3 font-semibold text-slate-300 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                    >
                      {translateText('Clear filters', getAppLanguage())}
                    </button>
                  )}
                </div>
                <div class="flex items-center justify-end">
                  <InfoTooltip label={translateText('Cash-funded stock holdings', getAppLanguage())}>{translateText('Holdings stay grouped by guest assignment; sorting is applied within each group.', getAppLanguage())}</InfoTooltip>
                </div>
              </section>
            )}
            <div id="cashStocksMobileCards" class="md:hidden space-y-2"
              aria-label={translateText('Cash-funded stock holdings', getAppLanguage())}>
              {displayHoldingRows.length === 0 ? (
                <p class="rounded-lg border border-dashed border-slate-800 px-3 py-5 text-center text-xs text-slate-500">
                  {translateText(!isAdmin && !guestUserId ? 'Verifying account access…' : guestUserId ? 'No active cash-funded stocks are linked to your account.' : 'No broker-reported cash holdings available.', getAppLanguage())}
                </p>
              ) : filteredDisplayHoldingRows.length === 0 ? (
                <p class="rounded-lg border border-dashed border-slate-800 px-3 py-5 text-center text-xs text-slate-500" role="status">
                  {translateText('No holdings match the current search or filters.', getAppLanguage())}
                </p>
              ) : visibleDisplayTableRows.map((row) => {
                if (row.type === 'group') {
                  return <div key={row.key} class="rounded-md border border-slate-800 bg-slate-900/70 px-3 py-2 text-center text-[10px] font-black uppercase tracking-wider text-cyan-300">{row.label || translateText('Loading guest name', getAppLanguage())}</div>;
                }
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
                    const type = getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, state.portfolioSettings?.defaultActiveTrancheType);
                    const mix = normalizeActiveTrancheMix(tranche.quantity, activeTrancheMixes[tranche.id] || activeTrancheMixes[tranche.ticker]);
                    const cashShares = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
                    return { tranche, cashShares, marginShares: Math.max(0, tranche.quantity - cashShares) };
                  });
                return (
                  <article key={row.key} class="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                    <div class="flex items-start justify-between gap-3">
                      <h3 class="text-base font-black tracking-wide text-cyan-300">{holding.ticker}</h3>
                      <p class="text-right text-lg font-bold tabular-nums text-white">
                        {metrics.marketValue !== null ? formatUSD(metrics.marketValue) : '—'}
                        <span class="mt-0.5 block text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Market value', getAppLanguage())}</span>
                      </p>
                    </div>
                    <dl class="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-slate-800 pt-3 text-xs">
                      <div>
                        <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Shares', getAppLanguage())}</dt>
                        <dd class="mt-0.5 font-mono font-semibold tabular-nums text-slate-200">{metrics.shares.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 })}</dd>
                      </div>
                      <div>
                        <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Unrealized P/L', getAppLanguage())}</dt>
                        <dd class={`mt-0.5 font-mono font-semibold tabular-nums ${!hasTotalPnl ? 'text-slate-500' : metrics.unrealizedPnl! >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                          {hasTotalPnl ? (metrics.unrealizedPnl! > 0 ? '+' : metrics.unrealizedPnl! < 0 ? '−' : '') + formatUSD(Math.abs(metrics.unrealizedPnl!)) : '—'}
                        </dd>
                      </div>
                      <div class="col-span-2">
                        <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Day:', getAppLanguage())} {translateText('Unrealized P/L', getAppLanguage())}</dt>
                        <dd class={`mt-0.5 font-mono font-semibold tabular-nums ${!hasDailyPnl ? 'text-slate-500' : dailyPnl! >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                          {hasDailyPnl ? (dailyPnl! > 0 ? '+' : dailyPnl! < 0 ? '−' : '') + formatUSD(Math.abs(dailyPnl!)) : '—'}
                        </dd>
                      </div>
                    </dl>
                    <details class="mt-3 border-t border-slate-800 pt-2">
                      <summary class="flex min-h-11 list-none cursor-pointer items-center justify-between gap-2 rounded px-1 py-1 text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
                        <span>{translateText('Details', getAppLanguage())}</span>
                        <span aria-hidden="true" class="text-cyan-300">⌄</span>
                      </summary>
                      <dl class="grid grid-cols-2 gap-x-3 gap-y-3 pt-2 text-xs">
                        <div>
                          <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Average entry', getAppLanguage())}</dt>
                          <dd class="mt-0.5 font-mono tabular-nums text-slate-200">{metrics.averagePrice !== null ? formatUSD(metrics.averagePrice) : '—'}</dd>
                        </div>
                        <div class="col-span-2">
                          <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Quote sources and observation times', getAppLanguage())}</dt>
                          <dd class="mt-0.5 text-[11px] leading-relaxed text-slate-300">{formatQuoteMetadata(holding, refreshIntervalMs)}</dd>
                        </div>
                        <div class="col-span-2">
                          <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Analyst target', getAppLanguage())}</dt>
                          <dd class="mt-0.5 text-[11px] text-slate-300">
                            {hasAnalystTarget
                              ? formatUSD(analystTarget.targetPrice!) +
                                (analystTarget.analystCount ? ` · ${analystTarget.analystCount} ${translateText('Analysts', getAppLanguage())}` : '')
                              : analystTarget?.status === 'loading'
                                ? translateText('Loading analyst target…', getAppLanguage())
                                : translateText('Analyst target unavailable', getAppLanguage())}
                          </dd>
                        </div>
                        <div class="col-span-2">
                          <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Funding', getAppLanguage())}</dt>
                          <dd class="mt-1 space-y-1">
                            {relatedTranches.length > 0 ? relatedTranches.map(({ tranche, cashShares, marginShares }) => (
                              <div key={tranche.id} class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300">
                                <span>{tranche.purchasedAt !== null ? new Date(tranche.purchasedAt).toLocaleDateString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US') : '—'}</span>
                                <span class="font-mono tabular-nums">
                                  {translateText('Cash', getAppLanguage())} {cashShares.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                                  <span class="px-1 text-slate-600" aria-hidden="true">/</span>
                                  {translateText('Margin', getAppLanguage())} {marginShares.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                                </span>
                              </div>
                            )) : <span class="text-[11px] text-slate-500">—</span>}
                          </dd>
                        </div>
                      </dl>
                    </details>
                  </article>
                );
              })}
            </div>
            <div class="hidden md:block">
              <TableScrollRegion label={translateText('Cash-funded stock holdings', getAppLanguage())} className="table-scroll-wrapper">
              <table id="cashStocksTable" class="cash-holdings-table w-full min-w-[960px] table-fixed text-left text-xs border-collapse">
                <caption class="sr-only">{translateText('Cash-funded stock holdings', getAppLanguage())}</caption>
                <thead class="sticky top-0 z-10 bg-slate-950/95 backdrop-blur-sm">
                  <tr class="border-b border-slate-800 text-slate-400 font-medium">
                    <th scope="col" class="sticky left-0 z-20 w-[12%] bg-slate-950/95 py-2 px-2">{translateText('Ticker', getAppLanguage())}</th>
                    <th scope="col" class="w-[9%] py-2 px-2 text-right whitespace-nowrap">{translateText('Qty', getAppLanguage())}</th>
                    <th scope="col" class="w-[12%] py-2 px-2 text-right whitespace-nowrap">{translateText('Market', getAppLanguage())}</th>
                    <th scope="col" class="w-[12%] py-2 px-2 text-right whitespace-nowrap">{translateText('Avg. Entry', getAppLanguage())}</th>
                    <th scope="col" class="w-[16%] py-2 px-2 text-right whitespace-nowrap">{translateText('Avg. Value', getAppLanguage())}</th>
                    <th scope="col" class="w-[16%] py-2 px-2 text-right whitespace-nowrap">{translateText('Market Value', getAppLanguage())}</th>
                    <th scope="col" class="w-[13%] py-2 px-2 text-right whitespace-nowrap">{translateText('P/L', getAppLanguage())}</th>
                    <th scope="col" class="w-[10%] py-2 px-2 text-right whitespace-nowrap">{translateText('Allocation', getAppLanguage())}</th>
                  </tr>
                </thead>
                <tbody id="cashStocksTableBody" class="cash-holdings-body divide-y divide-slate-800/60 font-mono">
                  {displayHoldingRows.length === 0 ? (
                    <tr class="cash-holding-empty-row">
                      <td colSpan={8} class="py-3 text-center text-slate-500 italic">
                        {translateText(!isAdmin && !guestUserId ? 'Verifying account access…' : guestUserId ? 'No active cash-funded stocks are linked to your account.' : 'No broker-reported cash holdings available.', getAppLanguage())}
                      </td>
                    </tr>
                  ) : filteredDisplayHoldingRows.length === 0 ? (
                    <tr class="cash-holding-empty-row">
                      <td colSpan={8} class="py-3 text-center text-slate-500 italic" role="status">
                        {translateText('No holdings match the current search or filters.', getAppLanguage())}
                      </td>
                    </tr>
                  ) : (
                    visibleDisplayTableRows.map((row) => {
                      if (row.type === 'group') {
                        return (
                          <tr key={row.key} class="cash-holding-group-row border-t border-slate-700 bg-slate-900/70">
                            <td colSpan={8} class="px-3 py-2 text-[10px] font-black uppercase tracking-wider text-cyan-300 text-center" style={{ textAlign: 'center' }}>
                              {row.label || (
                                <>
                                  <span aria-hidden="true" class="mx-auto block h-2.5 w-16 rounded-full bg-slate-700/80" />
                                  <span class="sr-only">{translateText('Loading guest name', getAppLanguage())}</span>
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      }
                      const h = row.holding;
                      const {
                        shares,
                        price,
                        averagePrice,
                        averageValue,
                        marketValue: val,
                        unrealizedPnl: totalDifference,
                        unrealizedPnlPercent: totalDifferencePercent,
                        allocation
                      } = getCashHoldingDisplayMetrics(h, stocksTotal, unpricedHoldingCount);
                      const hasAveragePrice = averagePrice !== null;
                      const hasMarketComparison = totalDifference !== null && totalDifferencePercent !== null;
                      const quoteMeta = formatQuoteMetadata(h, refreshIntervalMs);

                      const hasChange = typeof h.quoteDetails?.change === 'number' && Number.isFinite(h.quoteDetails.change);
                      const hasChangePercent = typeof h.quoteDetails?.changePercent === 'number' &&
                        Number.isFinite(h.quoteDetails?.changePercent);
                      const direction: SentimentDirection = hasChange
                        ? h.quoteDetails!.change! > 0
                          ? 'bullish'
                          : h.quoteDetails!.change! < 0
                            ? 'bearish'
                            : 'neutral'
                        : 'unknown';
                      const badgeText =
                        hasChange && hasChangePercent
                          ? `${h.quoteDetails!.changePercent!.toFixed(2)}%`
                          : sentimentLabel(direction);


                      return (
                        <tr key={row.key} class="cash-holding-row hover:bg-slate-900/40">
                          <td data-label={translateText('Ticker', getAppLanguage())} class="sticky left-0 z-10 bg-slate-950/95 py-2 px-3 text-cyan-300 font-bold">
                            <div class="inline-flex flex-wrap items-center gap-1.5">
                              <span>{h.ticker}</span>
                              <span
                                data-sentiment={direction}
                                title={
                                  direction === 'unknown'
                                    ? translateText('The selected data source did not provide a sentiment signal.', getAppLanguage())
                                    : translateText('A directional marker based only on the provider values shown in this section.', getAppLanguage())
                                }
                                class={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${BADGE_STYLES[direction] || BADGE_STYLES.unknown
                                  }`}
                              >
                                {badgeText}
                              </span>
                              <QuoteVolumeBadge volumeValue={h.quoteDetails?.volumeValue} currency={h.quoteDetails?.currency} lastTradeTime={h.quoteDetails?.lastTradeTime} serverTime={h.quoteDetails?.serverTime} isAdmin={isAdmin} />
                              {isAdmin && marketDepthAvailable && <button
                                type="button"
                                title={translateText('View live market depth for {ticker}', getAppLanguage()).replace('{ticker}', h.ticker)}
                                aria-label={translateText('Market Depth for {ticker}', getAppLanguage()).replace('{ticker}', h.ticker)}
                                onClick={() => emitUiEvent('market:depth-request', { ticker: h.ticker })}
                                class="rounded border border-emerald-800/70 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300 hover:bg-emerald-950/40"
                              >{translateText('Depth', getAppLanguage())}</button>}
                            </div>
                          </td>
                          <td data-label={translateText('Shares', getAppLanguage())} class="py-2 px-3 text-right text-slate-200 tabular-nums w-20 whitespace-nowrap">
                            {shares.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 })}
                          </td>
                          <td data-label={translateText('Market price', getAppLanguage())} class="py-2 px-3 text-right text-emerald-400 font-semibold tabular-nums whitespace-nowrap">
                            <span>{price !== null ? formatUSD(price) : '—'}</span>
                            {renderDailyQuoteSubtext(h.quoteDetails)}
                            <span class="mt-0.5 block text-[11px] font-normal text-slate-400">
                              {quoteMeta}
                            </span>
                          </td>
                          <td data-label={translateText('Average entry', getAppLanguage())} class="py-2 px-3 text-right text-slate-200 font-semibold tabular-nums whitespace-nowrap">
                            {hasAveragePrice ? formatUSD(averagePrice) : '—'}
                          </td>
                          <td data-label={translateText('Average value', getAppLanguage())} class="py-2 px-3 text-right text-slate-200 font-semibold tabular-nums whitespace-nowrap">
                            {averageValue !== null ? formatUSD(averageValue) : '—'}
                          </td>
                          <td data-label={translateText('Market value', getAppLanguage())} class="py-2 px-3 text-right text-white font-semibold tabular-nums whitespace-nowrap">
                            {val !== null ? formatUSD(val) : '—'}
                          </td>
                          <td data-label={translateText('Unrealized P/L', getAppLanguage())} class="py-2 px-3 text-right font-semibold tabular-nums whitespace-nowrap">
                            {hasMarketComparison ? (
                              <span
                                class={
                                  totalDifference! > 0
                                    ? 'text-emerald-400'
                                    : totalDifference! < 0
                                      ? 'text-rose-400'
                                      : 'text-slate-400'
                                }
                                title={translateText('Market value minus average purchase value', getAppLanguage())}
                              >
                                {totalDifference! > 0 ? '+' : totalDifference! < 0 ? '−' : ''}
                                {formatUSD(Math.abs(totalDifference!))}
                                <span class="block text-[10px] font-normal">
                                  {totalDifferencePercent! > 0 ? '+' : ''}
                                  {totalDifferencePercent!.toFixed(2)}%
                                </span>
                              </span>
                            ) : (
                              <span class="text-slate-500">—</span>
                            )}
                          </td>
                          <td data-label={translateText('Allocation', getAppLanguage())} class="py-2 px-3 text-right text-slate-300 tabular-nums">
                            {allocation !== null ? allocation.toFixed(1) + '%' : '—'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
                <tfoot id="cashStocksTableFooter" class="cash-holdings-footer border-t border-slate-700 font-mono">
                  {holdings.length > 0 && (
                    <tr>
                      <td data-label={translateText('Summary', getAppLanguage())} class="py-2 px-3 text-slate-300 font-bold" colSpan={6}>
                        {holdings.length} holding{holdings.length === 1 ? '' : 's'} · {translateText('Priced market value', getAppLanguage())}
                      </td>
                      <td data-label={translateText('Priced market value', getAppLanguage())} class="py-2 px-3 text-right text-white font-bold">
                        {pricedHoldingCount > 0 ? (unpricedHoldingCount > 0 ? '≥' : '') + formatUSD(stocksTotal) : '—'}
                      </td>
                      <td data-label={translateText('Allocation', getAppLanguage())} class="py-2 px-3 text-right text-slate-300 font-bold">
                        {unpricedHoldingCount === 0 && stocksTotal > 0 ? '100.0%' : '—'}
                      </td>
                    </tr>
                  )}
                </tfoot>
              </table>
              </TableScrollRegion>
            </div>
            <TablePagination
              tableLabel={translateText('Cash-funded stock holdings', getAppLanguage())}
              page={cashHoldingsPagination.currentPage}
              pageCount={cashHoldingsPagination.pageCount}
              pageSize={cashHoldingsPagination.pageSize}
              start={cashHoldingsPagination.start}
              end={cashHoldingsPagination.end}
              total={filteredDisplayHoldingRows.length}
              onPageChange={cashHoldingsPagination.setPage}
              onPageSizeChange={cashHoldingsPagination.setPageSize}
              controlsId="cashStocksTableBody"
            />
          </>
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

        {showActiveTranches && <section class="rounded-lg border border-slate-800 bg-slate-950/40 p-3 space-y-2" id="activeTranches" aria-labelledby="activeTranchesHeading">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
            <div>
              <h2 id="activeTranchesHeading" class="text-sm font-black uppercase tracking-wide text-cyan-300">{translateText('Open purchase lots', getAppLanguage())} ({activeTranches.length})</h2>
              <p class="mt-0.5 text-[10px] text-slate-500">{translateText('Individual purchase records from Freedom trade history. Review funding and guest assignments here.', getAppLanguage())}</p>
            </div>
            <div class="flex items-center gap-2">
              <span class={`text-[10px] font-bold uppercase tracking-wide ${state.brokerAccountInfo?.status === 'stale' ? 'text-amber-400' : state.brokerAccountInfo?.loaded ? 'text-emerald-400' : 'text-slate-500'}`}>
                {translateText(state.brokerAccountInfo?.status === 'stale' ? 'Broker data stale' : executedTrades.length ? 'Trades synced' : 'Waiting for trade history', getAppLanguage())}
              </span>
              <button type="button" aria-expanded={activeTranchesExpanded} aria-controls="activeTranchesPanel" onClick={() => setActiveTranchesExpanded(!activeTranchesExpanded)} class="inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-slate-700 px-2 py-1 text-[10px] font-bold text-cyan-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
                {translateText(activeTranchesExpanded ? 'Collapse' : 'Expand', getAppLanguage())}
              </button>
            </div>
          </div>
          {(guestDirectory.status === 'stale' || guestDirectory.status === 'error' || guestDirectory.status === 'refreshing') && (
            <div
              role={guestDirectory.status === 'refreshing' ? 'status' : 'alert'}
              aria-live="polite"
              class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between"
            >
              <span>
                {guestDirectory.status === 'refreshing'
                  ? translateText('Refreshing guest accounts…', getAppLanguage())
                  : guestDirectory.users.length > 0
                    ? translateText('Guest account refresh failed. Existing assignments are still shown.', getAppLanguage())
                    : translateText('Could not load guest accounts. Retry to restore guest assignments.', getAppLanguage())}
              </span>
              <button
                type="button"
                disabled={guestDirectory.status === 'refreshing'}
                onClick={retryGuestUsers}
                aria-label={translateText('Retry guest account list', getAppLanguage())}
                class="self-start inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 disabled:cursor-wait disabled:opacity-60 sm:self-auto"
              >{translateText(guestDirectory.status === 'refreshing' ? 'Retrying…' : 'Retry', getAppLanguage())}</button>
            </div>
          )}
          <div
            id="activeTranchesPanel"
            class={`expandable-motion ${activeTranchesExpanded ? 'is-expanded' : ''}`}
            aria-hidden={!activeTranchesExpanded}
          >
            <div class="expandable-motion__inner">
              <TableScrollRegion label={translateText('Open purchase lots and funding allocations', getAppLanguage())} className="table-scroll-wrapper" tabIndex={activeTranchesExpanded ? 0 : -1}>
                <table id="activeTranchesTable" class="active-tranches-table w-full min-w-[900px] text-left text-xs border-collapse">
                  <caption class="sr-only">{translateText('Open purchase lots and funding allocations', getAppLanguage())}</caption>
                  <thead class="active-tranches-head sticky top-0 z-10 bg-slate-950/95 backdrop-blur-sm">
                    <tr class="border-b border-slate-800 text-slate-500">
                      <th scope="col" class="sticky left-0 z-20 bg-slate-950/95 py-2 px-2">{translateText('Ticker', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2">{translateText('Purchase date', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-right">{translateText('Shares', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-right">{translateText('Avg. Cost', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-right">{translateText('Market value', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-center">{translateText('Funding', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-center">{translateText('Guest assignment', getAppLanguage())}</th>
                    </tr>
                  </thead>
                  <tbody id="activeTranchesTableBody" class="active-tranches-body divide-y divide-slate-800/60 font-mono">
                    {activeTranches.length === 0 ? (
                      <tr class="active-tranche-empty-row"><td colSpan={7} class="py-4 px-2 text-center font-sans text-slate-500 italic">
                        {translateText(executedTrades.length ? 'No open purchase lots.' : 'Open purchase lots will appear after Freedom trade history loads.', getAppLanguage())}
                      </td></tr>
                    ) : visibleActiveTranches.flatMap((tranche) => {
                      const type = getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, state.portfolioSettings?.defaultActiveTrancheType);
                      const mix = normalizeActiveTrancheMix(tranche.quantity, activeTrancheMixes[tranche.id] || activeTrancheMixes[tranche.ticker]);
                      const cashQuantity = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
                      const assignedGuestId = activeTrancheGuestAssignments[tranche.id] || '';
                      const draft = allocationDrafts[tranche.id];
                      const editing = expandedAllocationTranches.has(tranche.id) && Boolean(draft);
                      const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
                      const qty = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 4 });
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
                        draft.baseType !== type ||
                        draft.baseCash !== mix.cash ||
                        draft.baseMargin !== mix.margin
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
                      const editorId = 'funding-allocation-editor-' + tranche.id;
                      return [
                        <tr key={tranche.id} class="active-tranche-row hover:bg-slate-900/50">
                          <td data-label={translateText('Ticker', getAppLanguage())} class="sticky left-0 z-10 bg-slate-950/95 py-2 px-2 font-bold text-cyan-300">{tranche.ticker}</td>
                          <td data-label={translateText('Purchase date', getAppLanguage())} class="py-2 px-2 text-slate-400 tabular-nums whitespace-nowrap">{tranche.purchasedAt !== null ? new Date(tranche.purchasedAt).toLocaleString(locale, { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—'}</td>
                          <td data-label={translateText('Shares', getAppLanguage())} class="py-2 px-2 text-right text-slate-200 tabular-nums">{qty(tranche.quantity)}</td>
                          <td data-label={translateText('Avg. Cost', getAppLanguage())} class="py-2 px-2 text-right text-slate-300 tabular-nums">{tranche.averagePrice !== null ? formatUSD(tranche.averagePrice) : '—'}</td>
                          <td data-label={translateText('Market value', getAppLanguage())} class="py-2 px-2 text-right text-slate-200 tabular-nums">{tranche.marketValue !== null ? formatUSD(tranche.marketValue) : '—'}</td>
                          <td data-label={translateText('Funding', getAppLanguage())} class="py-2 px-2 text-center">
                            <div class="flex flex-col items-center gap-1.5">
                              <span class={'funding-summary max-w-full rounded-full border px-2 py-1 text-[10px] font-bold ' + tone}>{fundingText}</span>
                              <button type="button" aria-expanded={editing} aria-controls={editorId} onClick={editing ? closeEditor : openEditor}
                                class="inline-flex min-h-11 items-center justify-center rounded border border-slate-700 px-2.5 py-1 text-[10px] font-semibold text-cyan-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
                                {translateText(editing ? 'Close editor' : 'Edit allocation', getAppLanguage())}
                              </button>
                            </div>
                          </td>
                          <td data-label={translateText('Guest assignment', getAppLanguage())} class="py-2 px-2 text-center">
                            {cashQuantity > 0 ? (
                              <div class="flex flex-col items-center gap-1">
                                <select aria-label={translateText('Guest assignment', getAppLanguage()) + ': ' + tranche.ticker} value={assignedGuestId}
                                  onChange={(event) => emitBrokerEvent('broker:assign-active-tranche-guest', { trancheId: tranche.id, guestId: (event.currentTarget as HTMLSelectElement).value })}
                                  class="max-w-[11rem] rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[10px] text-slate-200" {...nonAuthFieldProps}>
                                  <option value="">{translateText('Unassigned', getAppLanguage())}</option>
                                  {assignedGuestId && !guestUsers.some((user) => user.id === assignedGuestId) && <option value={assignedGuestId}>{translateText('Guest unavailable', getAppLanguage())}</option>}
                                  {guestUsers.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                                </select>
                                <span class="text-[10px] tabular-nums text-slate-400">{qty(cashQuantity)} {translateText('cash shares', getAppLanguage())}</span>
                                {!guestUsersLoading && guestUsers.length === 0 && !guestDirectory.error && <span class="text-[10px] text-slate-400">{translateText('No guest accounts', getAppLanguage())}</span>}
                              </div>
                            ) : <span class="text-[10px] text-slate-600">{translateText('No cash allocation', getAppLanguage())}</span>}
                          </td>
                        </tr>,
                        ...(editing && draft ? [
                          <tr key={'allocation-' + tranche.id} class="active-tranche-allocation-row">
                            <td colSpan={7} class="px-3 py-3">
                              <section id={editorId} data-allocation-editor={tranche.id} class="rounded-lg border border-slate-700/80 bg-slate-900/70 p-3">
                                <div class="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
                                  <div>
                                    <h3 class="text-xs font-bold text-slate-100">{translateText('Funding allocation', getAppLanguage())} · {tranche.ticker}</h3>
                                    <p class="mt-1 text-[10px] text-slate-400">{translateText('Choose how this purchase lot is funded. Its share allocations must equal the lot quantity.', getAppLanguage())}</p>
                                  </div>
                                  <span class="text-[10px] font-semibold tabular-nums text-slate-300">{qty(tranche.quantity)} {translateText('total shares', getAppLanguage())}</span>
                                </div>
                                <div class="mt-3 grid grid-cols-1 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto]">
                                  <div class="space-y-1">
                                    <p class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{translateText('Funding type', getAppLanguage())}</p>
                                    <div class="funding-choice-group inline-flex w-full rounded-md border border-slate-700 p-0.5" role="group" aria-label={translateText('Operation type', getAppLanguage()) + ': ' + tranche.ticker}>
                                      <button type="button" aria-pressed={draft.type === 'cash'} onClick={() => chooseType('cash')} class={'inline-flex min-h-11 min-w-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ' + (draft.type === 'cash' ? 'bg-cyan-950 text-cyan-300' : 'text-slate-500 hover:text-slate-300')}>{translateText('Cash', getAppLanguage())}</button>
                                      <button type="button" aria-pressed={draft.type === 'margin'} onClick={() => chooseType('margin')} class={'inline-flex min-h-11 min-w-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400 ' + (draft.type === 'margin' ? 'bg-amber-950 text-amber-300' : 'text-slate-500 hover:text-slate-300')}>{translateText('Margin', getAppLanguage())}</button>
                                      <button type="button" aria-pressed={draft.type === 'mix'} onClick={() => chooseType('mix')} class={'inline-flex min-h-11 min-w-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400 ' + (draft.type === 'mix' ? 'bg-violet-950 text-violet-300' : 'text-slate-500 hover:text-slate-300')}>{translateText('Split', getAppLanguage())}</button>
                                    </div>
                                  </div>
                                  {draft.type === 'mix' ? (
                                    <div class="grid grid-cols-2 gap-2">
                                      <label class="space-y-1 text-[10px] font-semibold text-cyan-300">
                                        <span>{translateText('Cash shares', getAppLanguage())}</span>
                                        <input aria-label={translateText('Cash shares', getAppLanguage()) + ': ' + tranche.ticker} type="number" inputMode="decimal" min="0" max={tranche.quantity} step="any" value={draft.cash}
                                          onInput={(event) => setAllocationDrafts((current) => ({ ...current, [tranche.id]: { ...(current[tranche.id] || draft), cash: (event.currentTarget as HTMLInputElement).value } }))}
                                          class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2 py-2 text-right text-xs text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"  {...nonAuthFieldProps}/>
                                      </label>
                                      <label class="space-y-1 text-[10px] font-semibold text-amber-300">
                                        <span>{translateText('Margin shares', getAppLanguage())}</span>
                                        <input aria-label={translateText('Margin shares', getAppLanguage()) + ': ' + tranche.ticker} type="number" inputMode="decimal" min="0" max={tranche.quantity} step="any" value={draft.margin}
                                          onInput={(event) => setAllocationDrafts((current) => ({ ...current, [tranche.id]: { ...(current[tranche.id] || draft), margin: (event.currentTarget as HTMLInputElement).value } }))}
                                          class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2 py-2 text-right text-xs text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400"  {...nonAuthFieldProps}/>
                                      </label>
                                      <p class="col-span-2 text-right text-[10px] tabular-nums text-slate-400">{translateText('Total', getAppLanguage())}: {validMix ? qty(validMix.cash + validMix.margin) : '—'} / {qty(tranche.quantity)} {translateText('total shares', getAppLanguage())}</p>
                                    </div>
                                  ) : (
                                    <p class="rounded-md border border-slate-800 bg-slate-950/60 px-3 py-3 text-[10px] text-slate-300 sm:min-h-11">
                                      {translateText('All {count} shares will be assigned to {type}.', getAppLanguage()).replace('{count}', qty(tranche.quantity)).replace('{type}', translateText(draft.type === 'cash' ? 'Cash' : 'Margin', getAppLanguage()))}
                                    </p>
                                  )}
                                  <div class="flex items-center justify-end gap-2 sm:flex-col">
                                    <button type="button" disabled={!canSave} onClick={save}
                                      class="inline-flex min-h-11 min-w-20 items-center justify-center rounded bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-300 disabled:cursor-not-allowed disabled:opacity-40">{translateText('Save allocation', getAppLanguage())}</button>
                                    <button type="button" onClick={closeEditor}
                                      class="inline-flex min-h-11 min-w-20 items-center justify-center rounded border border-slate-600 px-3 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-300">{translateText('Cancel', getAppLanguage())}</button>
                                  </div>
                                </div>
                                {error && <p role="status" aria-live="polite" class="mt-2 text-[10px] font-semibold text-amber-300">{error}</p>}
                              </section>
                            </td>
                          </tr>
                        ] : [])
                      ];
                    })}
                  </tbody>
                  {activeTranches.length > 0 && <tfoot class="border-t border-slate-700"><tr>
                    <td colSpan={7} class="px-2 py-2 text-[10px] text-slate-500">{translateText('{count} open purchase lots · same-ticker purchases within 5 minutes are grouped', getAppLanguage()).replace('{count}', String(activeTranches.length))}</td>
                  </tr></tfoot>}
                </table>
              </TableScrollRegion>
              <TablePagination
                tableLabel={translateText('Open purchase lots and funding allocations', getAppLanguage())}
                page={activeTranchePagination.currentPage}
                pageCount={activeTranchePagination.pageCount}
                pageSize={activeTranchePagination.pageSize}
                start={activeTranchePagination.start}
                end={activeTranchePagination.end}
                total={activeTranches.length}
                onPageChange={activeTranchePagination.setPage}
                onPageSizeChange={activeTranchePagination.setPageSize}
                controlsId="activeTranchesTableBody"
              />
            </div>
          </div>
        </section>}
      </div>
    </div>
  );
}
