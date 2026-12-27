import { useState, useEffect, useReducer, useRef, useMemo, useCallback } from 'preact/hooks';
import { useDeviceDisclosure } from '../../ui/useDeviceDisclosure';
import { useApplicationRuntime } from '../../ui/ApplicationRuntimeContext';
import { portfolioStore, usePortfolioSelector } from '../../store/portfolioStore';
import { useSharedUiClock } from '../../ui/useSharedUiClock';
import { useQuoteRefreshInterval } from '../../ui/useQuoteRefreshInterval';
import {
  ACTIVITY_INDICATOR_MIN_VISIBLE_MS,
  WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS,
  useDelayedActivityVisibility
} from '../../ui/delayedActivityVisibility';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS, DEFAULT_GUEST_REFRESH_INTERVAL_MS } from '../../services/portfolioAutoRefresh';
import { getCachedUsers, listUsers, fetchYahooDeepStockData, type AuthUser } from '../../services/api';
import { brokerAdapterRegistry } from '../../services/brokerAdapters/registry';
import { loadSavedHistory } from '../../services/storage';
import { logSafeDiagnostic } from '../../services/safeDiagnostics';
import { addBrokerEventListener, emitBrokerEvent } from '../../services/brokerEventBus';
import { mergeBrokerExecutionHistory, preservePersistedBrokerFeeAllocations } from '../../domain/closedHistoryFees';
import { brokerExecutionHistoryReducer, createBrokerExecutionHistoryState } from '../../domain/brokerExecutionHistoryState';
import { balanceSyncReducer, createBalanceSyncState } from '../../domain/balanceSyncState';
import { createGuestDirectoryState, guestDirectoryReducer } from '../../domain/guestDirectoryState';
import { getActiveTrancheType, normalizeActiveTrancheMix, type FreedomExecutedTradeLike } from '../../domain/freedomPortfolio';
import { getAssignableActiveTrancheCashQuantity } from '../../domain/activeTrancheGuestAssignment';
import { getGuestAssignedCashHoldings } from '../../domain/guestPortfolio';
import { useCloudSyncStatus } from '../../ui/uiStateStore';
import { sliceTablePage, useTablePagination } from '../../ui/useTablePagination';
import {
  areCashCushionPortfolioStatesEqual,
  buildCashHoldingDisplayGroups,
  buildGuestStockCardViewModels,
  deriveCashCushionActiveTranches,
  deriveGuestAnalystTickerKey,
  filterAndSortCashHoldingDisplayRows,
  getReversibleBalanceAdjustmentEvents,
  selectCashCushionPortfolioState,
  shouldShowCashHoldingMarketDepth,
  summarizeCashHoldings,
  summarizeCashCushionFundingMix,
  validateActiveTrancheMixDraft
} from '../../features/cashCushion';
import { getAppLanguage, translateText } from '../../services/i18n';
import type { ActiveTrancheType } from '../../types/portfolio';
import type {
  ActiveTrancheAllocationDraft,
  CashCushionPurchaseLotRowViewModel,
  CashHoldingSortKey,
  CashHoldingTableRenderRow,
  GuestAnalystTarget,
  GuestStockCardViewModel
} from '../../features/cashCushion';
import {
  buildCashCushionHoldingTableRows,
  getCashCushionPositionIntegrityMessage
} from './cashCushionDeskViewModel';

const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

/**
 * Owns Balance desk lifecycle and derived view state. Portfolio and broker
 * values continue to come from the canonical store and existing broker events.
 *
 * The broker adapter import moved here with the lifecycle owner:
 * import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
 */
export function useCashCushionDeskViewModel({
  showActiveTranches,
  isAdmin,
  guestUserId,
  isActive
}: {
  showActiveTranches: boolean;
  isAdmin: boolean;
  guestUserId?: string;
  isActive: boolean;
}) {
  const applicationRuntime = useApplicationRuntime();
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
  const marketSessionClock = useSharedUiClock(30_000, isActive);
  useEffect(() => {
    if (!isActive) return;
    const refreshMarketSession = () => setMarketDepthAvailable(shouldShowCashHoldingMarketDepth());
    window.addEventListener('focus', refreshMarketSession);
    return () => window.removeEventListener('focus', refreshMarketSession);
  }, [isActive]);
  useEffect(() => {
    if (!isActive) return;
    setMarketDepthAvailable(shouldShowCashHoldingMarketDepth());
  }, [isActive, marketSessionClock]);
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
    let requestActive = true;
    void applicationRuntime.sync.requestPageData('BALANCE', 'navigation')
      .then((succeeded) => {
        if (!requestActive || !isActive) return;
        dispatchBalanceSync({ type: succeeded ? 'success' : 'failure' });
      }, () => {
        if (requestActive && isActive) dispatchBalanceSync({ type: 'failure' });
      });
    return () => {
      requestActive = false;
      removeRefreshingListener();
      removeAccountListener();
      removeRefreshCompleteListener();
      removeAccountErrorListener();
    };
  }, [applicationRuntime, isAdmin, isActive]);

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
  const { guestAssignments: activeTrancheGuestAssignments, types: activeTrancheTypes, mixes: activeTrancheMixes, tranches: activeTranches } = useMemo(
    () => deriveCashCushionActiveTranches({
      guestUserId,
      guestTranches: state.guestPortfolioSnapshot?.tranches,
      executedTrades,
      brokerAccountInfo: state.brokerAccountInfo,
      activeTrancheGuestAssignments: state.activeTrancheGuestAssignments,
      activeTrancheTypes: state.activeTrancheTypes,
      activeTrancheMixes: state.activeTrancheMixes,
      cashHoldings,
      positions
    }),
    [guestUserId, state.guestPortfolioSnapshot?.tranches, executedTrades, state.brokerAccountInfo, state.activeTrancheGuestAssignments, state.activeTrancheTypes, state.activeTrancheMixes, cashHoldings, positions]
  );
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
  const guestAnalystTickerKey = guestUserId ? deriveGuestAnalystTickerKey(guestHoldings) : '';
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
          ? {
            status: data.cacheMetadata?.freshness === 'stale' ? 'stale' as const : 'available' as const,
            targetPrice,
            ...(analystCount !== undefined ? { analystCount } : {})
          }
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

  const guestStockCards = useMemo<GuestStockCardViewModel[]>(
    () => guestUserId
      ? buildGuestStockCardViewModels({
        holdings: guestHoldings,
        activeTranches,
        guestAssignments: activeTrancheGuestAssignments,
        trancheTypes: activeTrancheTypes,
        trancheMixes: activeTrancheMixes,
        guestUserId,
        analystTargets: guestAnalystTargets
      })
      : [],
    [guestHoldings, activeTranches, activeTrancheGuestAssignments, activeTrancheTypes, activeTrancheMixes, guestUserId, guestAnalystTargets]
  );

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
  const positionIntegrityMessage = (code: string): string =>
    translateText(getCashCushionPositionIntegrityMessage(code), getAppLanguage());

  const { unpricedHoldingCount, pricedHoldingCount, stocksTotal } = useMemo(
    () => summarizeCashHoldings([...holdings]),
    [holdings]
  );
  const defaultActiveTrancheType = state.portfolioSettings?.defaultActiveTrancheType;
  const fundingSummary = useMemo(
    () => summarizeCashCushionFundingMix({
      activeTranches,
      trancheTypes: activeTrancheTypes,
      trancheMixes: activeTrancheMixes,
      defaultTrancheType: state.portfolioSettings?.defaultActiveTrancheType
    }),
    [activeTranches, activeTrancheTypes, activeTrancheMixes, state.portfolioSettings?.defaultActiveTrancheType]
  );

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
  const cashHoldingTableRows = useMemo<CashHoldingTableRenderRow[]>(
    () => buildCashCushionHoldingTableRows({
      visibleDisplayTableRows,
      stocksTotal,
      unpricedHoldingCount,
      guestAnalystTargets,
      activeTranches,
      activeTrancheTypes,
      activeTrancheMixes,
      defaultActiveTrancheType,
      refreshIntervalMs
    }),
    [visibleDisplayTableRows, stocksTotal, unpricedHoldingCount, guestAnalystTargets, activeTranches,
      activeTrancheTypes, activeTrancheMixes, defaultActiveTrancheType, refreshIntervalMs]
  );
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

  return {
    isAdmin,
    guestUserId,
    isLoading: isAdmin && balanceSync.status === 'loading' && !balanceSync.hasSnapshot,
    state,
    guestSyncStatus,
    holdingSearchInputRef,
    holdingSearchQuery,
    setHoldingSearchQuery,
    holdingSortKey,
    setHoldingSortKey,
    holdingSortDirection,
    setHoldingSortDirection,
    unpricedOnly,
    setUnpricedOnly,
    balanceAdjustmentReasons,
    setBalanceAdjustmentReasons,
    balanceAdjustmentNotice,
    pendingBalanceAdjustmentId,
    setPendingBalanceAdjustmentId,
    reversibleBalanceAdjustments,
    submitBalanceAdjustmentReversal,
    refreshIntervalMs,
    shouldReadBrokerHistory,
    marketDepthAvailable,
    balanceSync,
    retryBalance,
    brokerExecutionHistory,
    executedTrades,
    retryExecutedTrades,
    showBalanceRefreshIndicator,
    showExecutionHistoryIndicator,
    guestDirectory,
    guestUsers,
    guestUsersLoading,
    retryGuestUsers,
    activeTranches,
    activeTrancheGuestAssignments,
    activeTrancheTypes,
    activeTrancheMixes,
    activeTranchesExpanded,
    setActiveTranchesExpanded,
    activeTranchePagination,
    purchaseLotRows,
    guestHoldings,
    guestStockCards,
    positionIntegrityIssues,
    positionIntegrityMessage,
    unpricedHoldingCount,
    pricedHoldingCount,
    stocksTotal,
    fundingSummary,
    holdings,
    displayHoldingRows,
    filteredDisplayHoldingRows,
    cashHoldingTableRows,
    cashHoldingsPagination,
    hasActiveHoldingFilters,
    resetHoldingFilters
  };

}

export type CashCushionDeskViewModel = ReturnType<typeof useCashCushionDeskViewModel>;
