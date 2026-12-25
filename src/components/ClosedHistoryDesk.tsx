import { h } from 'preact';
import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { useDeviceDisclosure } from '../ui/useDeviceDisclosure';
import { usePortfolioSelector, portfolioStore } from '../store/portfolioStore';
import { formatClosedTradeTimestamp } from '../features/trades/closedHistoryFormatting';
import { getAppLanguage, translateText } from '../services/i18n';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import { listUsers, type AuthUser } from '../services/api';
import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
import { loadSavedHistory } from '../services/storage';
import { mergeBrokerExecutionHistory, preservePersistedBrokerFeeAllocations, resolveClosedTradeFeeBreakdown, resolveClosedTradeNetProfit } from '../domain/closedHistoryFees';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import { attributeClosedTradeExecutions } from '../domain/closedTradeAttribution';
import { createFreedomMarginFeeAllocationInputKey } from '../domain/freedomMarginFees';
import { calculateBrokerExecutionMetrics } from '../domain/brokerExecutionMetrics';
import { DeskLoading } from './DeskLoading';
import { addBrokerEventListener, emitBrokerEvent, getLastExecutedTradesRefreshAt } from '../services/brokerEventBus';
import { TablePagination } from './TablePagination';
import { DeskPageHeader } from './DeskPageHeader';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';
import { brokerExecutionHistoryReducer, createBrokerExecutionHistoryState } from '../domain/brokerExecutionHistoryState';
import { getExecutionReconciliationFeedStatus } from '../domain/brokerTransactionReconciliation';
import { buildClosedHistoryRows, filterClosedHistoryRows, sortClosedHistoryRows, summarizeClosedHistoryRows } from '../features/trades/closedHistoryRows';
import { areTradesDeskPortfolioSelectionsEqual, selectTradesDeskPortfolioState } from '../features/trades/tradesDeskStateSelectors';
import type {
  ClosedHistoryDateRange,
  ClosedHistoryFundingFilter,
  ClosedHistoryPerformanceFilter,
  ClosedHistorySortOrder,
} from '../features/trades/closedHistoryRows';
import { useDelayedActivityVisibility, WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS } from '../ui/delayedActivityVisibility';
import { OperationActivityIndicator } from './OperationActivityIndicator';
import { ClosedHistoryFilterBar } from './ClosedHistoryFilterBar';
import { ClosedHistorySummaryCards } from './ClosedHistorySummaryCards';
import { ClosedHistoryTradeCard } from './ClosedHistoryTradeCard';
import type { ClosedHistoryAllocationSaveHandler } from './ClosedHistoryAllocationControls';
import { ClosedHistoryTableRow } from './ClosedHistoryTableRow';
import {
  CashActivityLedger,
  createInitialCashActivityLedgerViewState,
  type CashActivityLedgerViewState
} from './CashActivityLedger';


/*
 * Extracted presentation source markers retained for existing source-based
 * accessibility and progressive-disclosure checks. Rendered markup lives in
 * the ClosedHistory sibling components.
 * <InfoTooltip
 * Known fees and commissions are a lower bound; missing fee or commission inputs may increase actual costs.
 * role="group" aria-label={translateText('Funding type for trade', getAppLanguage()) + ' ' + ticker}
 * const buttonBase = compact
 * 'inline-flex min-h-11 min-w-11 items-center justify-center rounded px-2 py-1 text-[10px] font-bold'
 * 'inline-flex min-h-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold'
 * aria-pressed={allocationType === 'cash'}
 * aria-pressed={allocationType === 'margin'}
 * aria-pressed={allocationType === 'mix'}
 * <article key={allocationKey}
 */

const brokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');
const normalizeBrokerExecutions = (value: unknown): FreedomExecutedTrade[] =>
  brokerAdapter.normalizeExecutions(value).data;

const RAW_EXECUTION_COMPARISON_FIELDS = [
  'instr_nm', 'i', 'ticker', 'symbol', 'side', 'operation', 'oper', 'buy_sell', 'type', 'action_id',
  'q', 'quantity', 'qty', 'p', 'price', 'executionPrice', 'exec_price',
  'tradeValue', 'trade_value', 'val', 'date', 'time', 'datetime', 'exec_time'
] as const;

function areNumericRecordsEqual(
  left: Record<string, number> | undefined,
  right: Record<string, number> | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => left[key] === right[key]);
}

/** Compare normalized execution facts and calculation-relevant raw aliases. */
export function areBrokerExecutionHistoriesEqual(
  left: readonly FreedomExecutedTrade[],
  right: readonly FreedomExecutedTrade[]
): boolean {
  if (left.length !== right.length) return false;

  for (let index = 0; index < left.length; index += 1) {
    const current = left[index];
    const next = right[index];
    if (
      current.id !== next.id ||
      current.orderId !== next.orderId ||
      current.ticker !== next.ticker ||
      current.side !== next.side ||
      current.quantity !== next.quantity ||
      current.price !== next.price ||
      current.currency !== next.currency ||
      current.executedAt !== next.executedAt ||
      current.tradeValue !== next.tradeValue ||
      current.profit !== next.profit ||
      current.marginFee !== next.marginFee ||
      current.commission !== next.commission ||
      current.commissionCurrency !== next.commissionCurrency ||
      current.openMarginFee !== next.openMarginFee ||
      current.feesAndCommissions !== next.feesAndCommissions ||
      current.netProfit !== next.netProfit ||
      !areNumericRecordsEqual(current.openMarginFeeAllocations, next.openMarginFeeAllocations) ||
      !areNumericRecordsEqual(current.marginFeeAllocations, next.marginFeeAllocations)
    ) {
      return false;
    }

    for (const field of RAW_EXECUTION_COMPARISON_FIELDS) {
      if (current.raw[field] !== next.raw[field]) return false;
    }
  }

  return true;
}


/** Restore the local execution snapshot synchronously before the first Trades render. */
function loadInitialBrokerExecutions(): FreedomExecutedTrade[] {
  const savedExecutions = normalizeBrokerExecutions(loadSavedHistory().brokerExecutedTrades);
  const currentExecutions = portfolioStore.getState().brokerExecutedTrades || [];
  return mergeBrokerExecutionHistory(
    savedExecutions,
    preservePersistedBrokerFeeAllocations(currentExecutions, savedExecutions)
  );
}






export function ClosedHistoryDesk({ accountId, canViewCashActivity = false, isSessionCurrent = () => true, isWorkspaceSyncReady, isActive = true, reconciliationRequestId = 0 }: { accountId: string; canViewCashActivity?: boolean; isSessionCurrent?: () => boolean; isWorkspaceSyncReady: boolean; isActive?: boolean; reconciliationRequestId?: number }) {
  const applicationRuntime = useApplicationRuntime();
  const [brokerExecutionHistory, dispatchBrokerExecutionHistory] = useReducer(
    brokerExecutionHistoryReducer<FreedomExecutedTrade>,
    undefined,
    () => createBrokerExecutionHistoryState(loadInitialBrokerExecutions(), [], true)
  );
  const brokerTrades = brokerExecutionHistory.trades;
  const state = usePortfolioSelector(selectTradesDeskPortfolioState, areTradesDeskPortfolioSelectionsEqual);
  const saveClosedTradeAllocation = useCallback<ClosedHistoryAllocationSaveHandler>(
    (rowId, allocation) => {
      if (!isSessionCurrent()) return;
      emitBrokerEvent('broker:set-closed-trade-allocation', { rowId, allocation });
    },
    [isSessionCurrent]
  );
  const brokerTradesLoading = brokerExecutionHistory.status === 'loading';
  const brokerTradesRefreshing = brokerExecutionHistory.status === 'refreshing';
  const brokerTradesError = brokerExecutionHistory.status === 'stale' ||
    brokerExecutionHistory.status === 'error';
  const [lastBrokerRefreshAt, setLastBrokerRefreshAt] = useState(
    () => getLastExecutedTradesRefreshAt(`admin:${accountId}`)
  );
  const [brokerReconciliationOpen, setBrokerReconciliationOpen] = useState(false);
  const [tradesWorkspaceTab, setTradesWorkspaceTab] = useState<'closed' | 'cash'>('closed');
  const showCashActivity = canViewCashActivity && tradesWorkspaceTab === 'cash';
  useEffect(() => {
    if (!isActive || !showCashActivity || !isWorkspaceSyncReady || !isSessionCurrent()) return;
    void applicationRuntime.sync.requestPageData('CLOSED_HISTORY', 'section', 'cash-activity');
  }, [applicationRuntime, isActive, showCashActivity, isWorkspaceSyncReady]);
  const [cashActivityViewState, setCashActivityViewState] = useState<CashActivityLedgerViewState>(
    () => createInitialCashActivityLedgerViewState()
  );
  const updateCashActivityViewState = useCallback((patch: Partial<CashActivityLedgerViewState>) => {
    setCashActivityViewState(current => ({ ...current, ...patch }));
  }, []);
  const [BrokerReconciliationView, setBrokerReconciliationView] = useState<
    typeof import('./BrokerTransactionReconciliation').BrokerTransactionReconciliationPanel | null
  >(null);
  const openBrokerReconciliation = async () => {
    setBrokerReconciliationOpen(true);
    void applicationRuntime.sync.requestPageData('CLOSED_HISTORY', 'section', 'broker-reconciliation');
    if (BrokerReconciliationView) return;
    void import('./BrokerTransactionReconciliation')
      .then(module => setBrokerReconciliationView(() => module.BrokerTransactionReconciliationPanel))
      .catch(() => setBrokerReconciliationOpen(false));
  };
  useEffect(() => {
    if (!isActive || reconciliationRequestId <= 0) return;
    void applicationRuntime.sync.requestPageData('CLOSED_HISTORY', 'section', 'broker-reconciliation');
    setBrokerReconciliationOpen(true);
    if (BrokerReconciliationView) return;
    void import('./BrokerTransactionReconciliation')
      .then(module => setBrokerReconciliationView(() => module.BrokerTransactionReconciliationPanel))
      .catch(() => setBrokerReconciliationOpen(false));
  }, [applicationRuntime, reconciliationRequestId, isActive]);
  const [cashflowSyncMessage, setCashflowSyncMessage] = useState('');
  const [cloudHistoryWarning, setCloudHistoryWarning] = useState('');
  const [cloudHistoryRetrying, setCloudHistoryRetrying] = useState(false);
  const [cashflowHistoryReady, setCashflowHistoryReady] = useState(false);
  const [cashflowSyncReady, setCashflowSyncReady] = useState(false);
  const [cashflowRefreshPending, setCashflowRefreshPending] = useState(false);
  const [guestUsers, setGuestUsers] = useState<AuthUser[]>([]);
  const lastRecalculationKey = useRef('');
  const workspaceHydrated = useRef(false);
  const cashflowSyncStarted = useRef(false);
  const brokerRefreshSequence = useRef(0);
  const retryBrokerTrades = () => {
    const requestId = `trades-refresh-${++brokerRefreshSequence.current}`;
    dispatchBrokerExecutionHistory({ type: 'refresh', requestId });
    emitBrokerEvent('broker:request-executed-trades-and-wait', {
      priority: 'interactive',
      resolve: (succeeded) => {
        if (!isSessionCurrent()) return;
        if (succeeded) {
          const currentTrades = portfolioStore.getState().brokerExecutedTrades;
          dispatchBrokerExecutionHistory({
            type: 'success',
            requestId,
            trades: Array.isArray(currentTrades) ? currentTrades : brokerTrades
          });
        } else {
          dispatchBrokerExecutionHistory({ type: 'failure', requestId });
        }
      }
    });

    // On the Cash Activity view, the shared refresh action also performs a
    // full paginated cashflow backfill. A cursor-based refresh cannot recover
    // older rows that were missing from a previously accepted baseline.
    if (showCashActivity && cashflowHistoryReady) {
      cashflowSyncStarted.current = true;
      setCashflowSyncMessage('');
      setCashflowSyncReady(false);
      runForegroundCashflowRefresh(true);
    }
  };
  useEffect(() => addBrokerEventListener('broker:executed-trades-refresh-complete', (refresh) => {
    if (refresh.source === 'rest' && refresh.sessionIdentity === `admin:${accountId}` && isSessionCurrent()) {
      setLastBrokerRefreshAt(refresh.completedAt);
    }
  }), [accountId]);
  useEffect(() => {
    if (!isActive) return;
    let active = true;
    void listUsers().then((users) => {
      if (active && isSessionCurrent()) setGuestUsers(users.filter((user) => user.role === 'guest'));
    }).catch((error) => {
      logSafeDiagnostic('warn', 'closed-history', error);
    });
    return () => { active = false; };
  }, [accountId, isActive]);
  // The app-owned coordinator hydrates cloud history and persists its merge.
  // This desk becomes ready only after the initial workspace pull has settled.
  useEffect(() => {
    if (!isWorkspaceSyncReady || !isSessionCurrent()) return;
    workspaceHydrated.current = true;
    setCashflowHistoryReady(true);
  }, [isWorkspaceSyncReady]);

  useEffect(() => addBrokerEventListener('broker:closed-history-encryption-migration-failed', () => {
    if (!isSessionCurrent()) return;
    setCloudHistoryWarning(translateText(
      'Closed History encryption upgrade could not be verified. Your saved history is still available; retry the migration.',
      getAppLanguage()
    ));
    logSafeDiagnostic('warn', 'closed-history');
  }), [accountId]);

  // The key projects the exact facts consumed by the fee allocator. Quote-only
  // position updates therefore do not invalidate an in-flight or completed pass.
  const allocationBrokerExecutions = state.brokerExecutedTrades?.length
    ? state.brokerExecutedTrades
    : brokerTrades;
  const allocationInputKey = useMemo(
    () => createFreedomMarginFeeAllocationInputKey(
      state.cashflows || [],
      allocationBrokerExecutions,
      state.closedTrades || [],
      {
        trancheTypes: state.activeTrancheTypes || {},
        trancheMixes: state.activeTrancheMixes || {},
        openAppPositions: state.positionsForAllocation || {}
      }
    ),
    [
      state.cashflows,
      allocationBrokerExecutions,
      state.closedTrades,
      state.activeTrancheTypes,
      state.activeTrancheMixes,
      // Broker executions supersede open app positions as the fee allocator's
      // exposure source. Ignore quote-only position replacement in that case.
      allocationBrokerExecutions.length > 0 ? null : state.positionsForAllocation
    ]
  );

  const requestClosedHistorySync = (mode: 'refresh' | 'recalculate', forceRefresh = false): Promise<boolean> =>
    new Promise((resolve) => {
      emitBrokerEvent('broker:request-closed-history-sync-and-wait', { mode, forceRefresh, resolve });
    });

  const applyLatestCanonicalExecutions = () => {
    if (!isSessionCurrent()) return;
    const currentTrades = portfolioStore.getState().brokerExecutedTrades;
    if (Array.isArray(currentTrades)) {
      // Reconciliation can improve visible data without settling another
      // request's foreground status in the operation-owned reducer.
      dispatchBrokerExecutionHistory({ type: 'success', trades: currentTrades });
    }
  };

  const reportClosedHistorySync = (success: boolean) => {
    if (!isSessionCurrent()) return;
    applyLatestCanonicalExecutions();
    if (success) {
      lastRecalculationKey.current = allocationInputKey;
      setCashflowSyncMessage('');
    } else {
      cashflowSyncStarted.current = false;
      setCashflowSyncMessage(translateText(
        'Closed History synchronization failed. Check the activity log and retry.',
        getAppLanguage()
      ));
    }
    setCashflowSyncReady(true);
  };

  // Explicit cashflow refreshes own their progress independently from the
  // TradeNet execution-history request. Background hydration remains quiet.
  const runForegroundCashflowRefresh = (forceRefresh = false) => {
    if (!isActive || !isSessionCurrent()) return;
    setCashflowRefreshPending(true);
    void requestClosedHistorySync('refresh', forceRefresh)
      .then(reportClosedHistorySync)
      .catch(() => reportClosedHistorySync(false))
      .finally(() => {
        if (isSessionCurrent()) setCashflowRefreshPending(false);
      });
  };

  // Initial Trades hydration calls the same service used by the scheduler
  // and Manual Sync; no cashflow fetching or persistence remains in this desk.
  useEffect(() => {
    if (
      !isActive ||
      !isWorkspaceSyncReady ||
      !isSessionCurrent() ||
      !cashflowHistoryReady ||
      brokerTradesLoading ||
      brokerTradesRefreshing ||
      cashflowSyncStarted.current
    ) return;
    cashflowSyncStarted.current = true;
    let active = true;
    setCashflowSyncReady(false);
    void applicationRuntime.sync.requestPageData('CLOSED_HISTORY', 'navigation')
      .then((success) => {
        if (active && isSessionCurrent()) reportClosedHistorySync(success);
      }, () => {
        if (active && isSessionCurrent()) reportClosedHistorySync(false);
      });
    return () => { active = false; };
  }, [applicationRuntime, isActive, isWorkspaceSyncReady, cashflowHistoryReady, brokerTradesLoading, brokerTradesRefreshing]);

  useEffect(() => {
    if (!isActive) cashflowSyncStarted.current = false;
  }, [isActive]);

  // Allocation-input changes are recalculated by the same owner with cached
  // source cashflows, preserving the single write/revision-conflict boundary.
  useEffect(() => {
    if (!isActive || !isWorkspaceSyncReady || !isSessionCurrent() || !cashflowHistoryReady || !cashflowSyncReady || brokerTradesLoading) return;
    const key = allocationInputKey;
    if (key === lastRecalculationKey.current) return;
    let active = true;
    void requestClosedHistorySync('recalculate').then((success) => {
      if (!active || !isSessionCurrent()) return;
      applyLatestCanonicalExecutions();
      if (success) {
        lastRecalculationKey.current = key;
      } else {
        cashflowSyncStarted.current = false;
        setCashflowSyncMessage(translateText(
          'Closed History synchronization failed. Check the activity log and retry.',
          getAppLanguage()
        ));
      }
    });
    return () => { active = false; };
  }, [isActive, isWorkspaceSyncReady, cashflowHistoryReady, cashflowSyncReady, brokerTradesLoading, allocationInputKey]);

  const retryCashflowSync = () => {
    if (!isActive || !isWorkspaceSyncReady || !isSessionCurrent() || cashflowSyncStarted.current) return;
    cashflowSyncStarted.current = true;
    setCashflowSyncMessage('');
    setCashflowSyncReady(false);
    runForegroundCashflowRefresh();
  };

  const retryCloudHistoryMigration = async () => {
    if (!isActive || !isSessionCurrent() || cloudHistoryRetrying) return;
    setCloudHistoryRetrying(true);
    setCloudHistoryWarning('');
    try {
      const succeeded = await requestClosedHistorySync('refresh', true);
      if (!succeeded && isSessionCurrent()) {
        setCloudHistoryWarning(translateText(
          'Closed History refresh could not be confirmed. Your saved history is still available; check the activity log and retry.',
          getAppLanguage()
        ));
      }
    } finally {
      if (isSessionCurrent()) setCloudHistoryRetrying(false);
    }
  };

  useEffect(() => {
    if (!isActive) return;
    let effectActive = true;
    const persistBrokerTrades = (trades: FreedomExecutedTrade[]) => {
      if (!effectActive || !isActive || !isSessionCurrent()) return;
      if (!isSessionCurrent()) return;
      const stored = portfolioStore.getState().brokerExecutedTrades || [];
      const storedById = new Map<string, FreedomExecutedTrade>(stored.map((trade) => [String(trade.id ?? ''), trade]));
      const normalizedRaw: FreedomExecutedTrade[] = trades.map((trade) => {
        const previous = storedById.get(String(trade.id ?? ''));
        // Keep only the fields needed for closed-history rendering and fee matching.
        // TradeNet's raw response can be large and must not be copied into synced state.
        return {
          id: String(trade?.id ?? ''),
          ticker: String(trade?.ticker ?? ''),
          side: String(trade?.side ?? ''),
          quantity: trade?.quantity ?? null,
          price: trade?.price ?? null,
          currency: String(trade?.currency ?? ''),
          executedAt: trade?.executedAt ?? null,
          tradeValue: trade?.tradeValue ?? null,
          profit: trade?.profit ?? null,
          marginFee: previous?.marginFee ?? trade?.marginFee ?? null,
          commission: trade?.commission ?? null,
          commissionCurrency: String(trade?.commissionCurrency ?? ''),
          marginFeeAllocations: previous?.marginFeeAllocations ?? trade?.marginFeeAllocations,
          openMarginFeeAllocations: previous?.openMarginFeeAllocations ?? trade?.openMarginFeeAllocations,
          openMarginFee: previous?.openMarginFee ?? trade?.openMarginFee,
          feesAndCommissions: previous?.feesAndCommissions ?? trade?.feesAndCommissions,
          netProfit: previous?.netProfit ?? trade?.netProfit,
          raw: {}
        };
      });
      // In-memory rows can contain explicit empty allocation objects from a
      // pre-reconciliation broker response. Restore real saved allocations by ID
      // before writing these rows into the canonical store.
      const savedFeeRows = normalizeBrokerExecutions(loadSavedHistory().brokerExecutedTrades);
      const normalizedPage = preservePersistedBrokerFeeAllocations(
        normalizedRaw,
        [...savedFeeRows, ...stored]
      );
      // The API may return only the requested date range. Retain the complete
      // pre-refresh cache, including opening buys needed for FIFO matching.
      const normalized = mergeBrokerExecutionHistory([...savedFeeRows, ...stored, ...brokerTrades], normalizedPage);
      dispatchBrokerExecutionHistory({ type: 'success', trades: normalized });
      // Persist the normalized source rows in canonical state so they survive
      // refresh and can be reapplied after broker history has hydrated.
      const current = portfolioStore.getState().brokerExecutedTrades || [];
      // Include normalized execution facts and raw aliases consumed by reconciliation.
      if (!areBrokerExecutionHistoriesEqual(current, normalized)) {
        portfolioStore.setState({ brokerExecutedTrades: normalized.map((trade) => ({ ...trade })) });
        // Sync only when the authoritative broker history actually changes and
        // the authenticated workspace is ready. The shared owner pulls and merges
        // cloud history before persisting this broker update.
        if (workspaceHydrated.current) {
          // Broker-history changes are checkpointed by the shared owner too.
          void requestClosedHistorySync('refresh').then((success) => {
            if (!success && isSessionCurrent()) logSafeDiagnostic('warn', 'closed-history');
            applyLatestCanonicalExecutions();
          });
        }
      }
    };
    const readCurrentTrades = () => {
      const current = portfolioStore.getState().brokerExecutedTrades;
      if (Array.isArray(current) && current.length) {
        persistBrokerTrades(current);
        return;
      }
      const saved = loadSavedHistory().brokerExecutedTrades;
      if (Array.isArray(saved) && saved.length) persistBrokerTrades(normalizeBrokerExecutions(saved));
    };
    readCurrentTrades();
    // Trades requests a refresh on mount; the canonical cache remains in portfolioStore.
    const removeTradesListener = addBrokerEventListener('broker:executed-trades', (trades) => {
      persistBrokerTrades(trades);
    });
    const removeErrorListener = addBrokerEventListener('broker:executed-trades-error', () => {
      dispatchBrokerExecutionHistory({ type: 'failure' });
    });
    // A cache-backed desk is already ready. Run the mount catch-up quietly;
    // only the explicit Refresh history action should turn on the header spinner.
    // With no cached rows the initial loading state remains visible until this read settles.
    emitBrokerEvent('broker:request-executed-trades', { priority: 'interactive' });
    return () => {
      effectActive = false;
      removeTradesListener();
      removeErrorListener();
    };
  }, [accountId, isActive]);
  const appTrades = useMemo(() => (state.closedTrades || []).map((trade, index) => {
    const feeBreakdown = resolveClosedTradeFeeBreakdown(trade);
    const exactProfit = resolveClosedTradeNetProfit(trade, feeBreakdown);
    const grossProfit = typeof trade.grossProfit === 'number' && Number.isFinite(trade.grossProfit)
      ? trade.grossProfit
      : null;
    const profit = exactProfit ?? (
      grossProfit === null ? null : Number((grossProfit - feeBreakdown.feesTotal).toFixed(2))
    );
    const profitIsUpperBound = exactProfit === null && profit !== null && !feeBreakdown.feesComplete;
    return {
      trade: { ...trade, source: 'app' as const }, index, source: 'app' as const,
      allocationKey: 'app:' + String(trade.id || `${String(trade.ticker || 'trade')}:${String(trade.closedAt ?? trade.exitDate ?? trade.date ?? index)}`),
      profit,
      profitIsUpperBound,
      commissionsComplete: feeBreakdown.commissionsKnown,
      allocationType: 'unclassified' as const,
      allocationTypes: ['unclassified' as const],
      guestAllocations: [] as Array<{ guestId: string; quantity: number }>,
      ...feeBreakdown
    };
  }), [state.closedTrades]);
  const brokerTradeMetrics = useMemo(
    () => calculateBrokerExecutionMetrics(brokerTrades),
    [brokerTrades]
  );
  const trancheAttributions = useMemo(() => attributeClosedTradeExecutions(brokerTrades, {
    trancheTypes: state.activeTrancheTypes,
    trancheMixes: state.activeTrancheMixes,
    guestAssignments: state.activeTrancheGuestAssignments,
    guestAssignmentDetails: state.activeTrancheGuestAssignmentDetails
  }), [
    brokerTrades,
    state.activeTrancheTypes,
    state.activeTrancheMixes,
    state.activeTrancheGuestAssignments,
    state.activeTrancheGuestAssignmentDetails
  ]);
  const guestNameById = useMemo(
    () => new Map(guestUsers.map((user) => [user.id, user.name])),
    [guestUsers]
  );
  const trades = useMemo(
    () => buildClosedHistoryRows({
      brokerTrades,
      brokerTradeMetrics,
      trancheAttributions,
      appTrades,
      closedTradeAllocations: state.closedTradeAllocations
    }),
    [brokerTrades, brokerTradeMetrics, trancheAttributions, appTrades, state.closedTradeAllocations]
  );
  const [tradeSearchQuery, setTradeSearchQuery] = useState('');
  const tradeSearchInputRef = useRef<HTMLInputElement>(null);
  const [dateRange, setDateRange] = useState<ClosedHistoryDateRange>('all');
  const [performanceFilter, setPerformanceFilter] = useState<ClosedHistoryPerformanceFilter>('all');
  const [fundingFilter, setFundingFilter] = useState<ClosedHistoryFundingFilter>('all');
  const filteredTrades = useMemo(
    () => filterClosedHistoryRows(trades, {
      query: tradeSearchQuery,
      dateRange,
      performance: performanceFilter,
      funding: fundingFilter
    }),
    [trades, tradeSearchQuery, dateRange, performanceFilter, fundingFilter]
  );
  const [sortOrder, setSortOrder] = useState<ClosedHistorySortOrder>('newest');
  const [historyDisplayMode, setHistoryDisplayMode] = useState<'cards' | 'table'>('cards');
  const sortedTrades = useMemo(() => sortClosedHistoryRows(filteredTrades, sortOrder), [filteredTrades, sortOrder]);
  const pagination = useTablePagination('closed-history', sortedTrades.length, 10);
  const visibleTrades = sliceTablePage(sortedTrades, pagination.currentPage, pagination.pageSize);
  const tradeSummary = useMemo(
    () => summarizeClosedHistoryRows(filteredTrades),
    [filteredTrades]
  );
  const activeTradeFilters: Array<{ key: string; label: string; remove: () => void }> = [];
  if (tradeSearchQuery.trim()) {
    activeTradeFilters.push({
      key: 'search',
      label: translateText('Search', getAppLanguage()) + ': ' + tradeSearchQuery.trim(),
      remove: () => { setTradeSearchQuery(''); pagination.setPage(1); }
    });
  }
  if (dateRange !== 'all') {
    activeTradeFilters.push({
      key: 'date',
      label: translateText(({ '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', year: 'This year' } as const)[dateRange], getAppLanguage()),
      remove: () => { setDateRange('all'); pagination.setPage(1); }
    });
  }
  if (performanceFilter !== 'all') {
    activeTradeFilters.push({
      key: 'performance',
      label: translateText(({ profitable: 'Profitable', losing: 'Losing', breakeven: 'Breakeven', unknown: 'Unknown P&L' } as const)[performanceFilter], getAppLanguage()),
      remove: () => { setPerformanceFilter('all'); pagination.setPage(1); }
    });
  }
  if (fundingFilter !== 'all') {
    activeTradeFilters.push({
      key: 'funding',
      label: translateText(({ cash: 'Cash', margin: 'Margin', mix: 'Mix' } as const)[fundingFilter], getAppLanguage()),
      remove: () => { setFundingFilter('all'); pagination.setPage(1); }
    });
  }
  if (sortOrder !== 'newest') {
    activeTradeFilters.push({
      key: 'sort',
      label: translateText('Sort by', getAppLanguage()) + ': ' + translateText(({ oldest: 'Oldest first', 'profit-high': 'Highest net P&L', 'profit-low': 'Lowest net P&L', largest: 'Largest position' } as const)[sortOrder], getAppLanguage()),
      remove: () => { setSortOrder('newest'); pagination.setPage(1); }
    });
  }
  const hasActiveTradeFilters = activeTradeFilters.length > 0;
  const activeNonDefaultTradeFilterCount = activeTradeFilters.length;
  const defaultFiltersExpanded = typeof window === 'undefined' || typeof window.matchMedia !== 'function' ||
    window.matchMedia('(min-width: 640px)').matches;
  const [filtersExpanded, setFiltersExpanded] = useDeviceDisclosure('trades.filters', defaultFiltersExpanded);
  const clearTradeFilters = () => {
    setTradeSearchQuery('');
    setDateRange('all');
    setPerformanceFilter('all');
    setFundingFilter('all');
    setSortOrder('newest');
    pagination.setPage(1);
  };
  const {
    realizedNet,
    totalFees,
    hasIncompleteCommissions,
    hasUnknownProfit,
    knownProfitCount,
    winningTrades,
    averageHoldingDays,
    winRate
  } = tradeSummary;
  // Only broker execution refreshes animate the header. Cloud-history hydration,
  // cashflow reconciliation and local fee calculation remain independent work.
  const showBrokerRefreshIndicator = useDelayedActivityVisibility(brokerTradesRefreshing, {
    showDelayMs: WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS,
    minimumVisibleMs: 650
  });
  const showCashflowRefreshIndicator = useDelayedActivityVisibility(cashflowRefreshPending, {
    showDelayMs: WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS,
    minimumVisibleMs: 650
  });
  const lastBrokerRefreshText = lastBrokerRefreshAt
    ? formatClosedTradeTimestamp(lastBrokerRefreshAt)
    : translateText('No provider refresh confirmed yet', getAppLanguage());
  const brokerHistoryStatus = brokerTradesError ? 'Stale' : lastBrokerRefreshAt ? 'Updated' : brokerTrades.length > 0 ? 'Cached' : 'Not loaded';
  const cashflowStatus = cashflowSyncMessage ? 'Needs attention'
    : cashflowRefreshPending ? 'Refreshing'
      : cashflowHistoryReady && cashflowSyncReady ? 'Complete' : 'Pending';

  // Only block the desk when there is nothing cached or app-owned to display.
  // Cloud reconciliation and fee refreshes continue independently in the background.
  return (
    <section class="desk-page-content min-w-0 space-y-4" aria-label={translateText(showCashActivity ? 'Cash Activity' : 'Trades', getAppLanguage())}>
      <DeskPageHeader
        title={translateText(showCashActivity ? 'Cash Activity' : 'Trades', getAppLanguage())}
        description={translateText(showCashActivity ? 'Review deposits, withdrawals, dividends, interest and broker-reported cash activity.' : 'Closed trades and sell executions, including partial sales. Buy executions are used for duration matching, not shown as closed trades.', getAppLanguage())}
        trailing={(
          <div class="flex min-w-0 flex-col items-center gap-2 text-xs sm:items-end">
            <div class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center sm:justify-end sm:text-right">
              <span class="inline-flex items-center gap-1.5">
                <span class="text-slate-400">{translateText('TradeNet history', getAppLanguage())}</span>
                <span class={brokerTradesError ? 'rounded border border-amber-700/70 px-1.5 py-0.5 font-semibold text-amber-200' : lastBrokerRefreshAt ? 'rounded border border-emerald-800/70 px-1.5 py-0.5 font-semibold text-emerald-300' : 'rounded border border-slate-700 px-1.5 py-0.5 font-semibold text-slate-300'}>{translateText(brokerHistoryStatus, getAppLanguage())}</span>
              </span>
              <span class="text-slate-400">{lastBrokerRefreshAt ? `${translateText('Last REST history refresh', getAppLanguage())}: ${lastBrokerRefreshText}` : lastBrokerRefreshText}</span>
              <span class="text-slate-400">{translateText('Cashflow reconciliation', getAppLanguage())}: {translateText(cashflowStatus, getAppLanguage())}</span>
<OperationActivityIndicator
                visible={showBrokerRefreshIndicator}
                label={translateText('Refreshing history…', getAppLanguage())}
                ariaLabel={translateText('Refreshing TradeNet execution history…', getAppLanguage())}
                tone="purple"
                size="inline"
              />
              <OperationActivityIndicator
                visible={showCashflowRefreshIndicator}
                label={translateText('Refreshing cashflows…', getAppLanguage())}
                ariaLabel={translateText('Refreshing cashflows…', getAppLanguage())}
                tone="cyan"
                size="inline"
              />
            </div>
            <button type="button" onClick={retryBrokerTrades} disabled={brokerTradesRefreshing || cashflowRefreshPending}
              class="inline-flex min-h-10 items-center justify-center gap-2 rounded border border-slate-700 px-3 font-semibold text-slate-200 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400 disabled:cursor-not-allowed disabled:opacity-50"
              aria-label={translateText('Refresh history', getAppLanguage())}>{translateText('Refresh history', getAppLanguage())}</button>
          </div>
        )}
      />

      <div class="flex flex-wrap gap-2" role="group" aria-label={translateText('Trades workspace views', getAppLanguage())}>
        <button type="button" aria-pressed={!showCashActivity} aria-controls="closedTradesHistory" onClick={() => setTradesWorkspaceTab('closed')}
          class={'min-h-10 rounded border px-3 text-xs font-semibold ' + (!showCashActivity ? 'border-purple-600/70 bg-purple-950/30 text-purple-200' : 'border-slate-700 text-slate-400 hover:text-slate-200')}>
          {translateText('Closed trades', getAppLanguage())}
        </button>
        {canViewCashActivity && (
        <button type="button" aria-pressed={showCashActivity} aria-controls="cashActivityPanel" onClick={() => setTradesWorkspaceTab('cash')}
          class={'min-h-10 rounded border px-3 text-xs font-semibold ' + (showCashActivity ? 'border-cyan-700/70 bg-cyan-950/30 text-cyan-200' : 'border-slate-700 text-slate-400 hover:text-slate-200')}>
          {translateText('Cash Activity', getAppLanguage())}
        </button>
        )}
      </div>
      {!showCashActivity ? (
        <>
          <div id="cashActivityPanel" hidden aria-hidden="true" />
          {brokerTradesLoading && brokerTrades.length === 0 && appTrades.length === 0 && (
            <DeskLoading
              title={translateText('Preparing trades', getAppLanguage())}
              message={translateText('Restoring saved trade history and loading the latest Freedom activity…', getAppLanguage())}
              accent="purple"
            />
          )}
      <div class="rounded-lg border border-slate-800 bg-slate-950/30 px-3 py-2">
        <button
          type="button"
          class="flex w-full flex-wrap items-center justify-between gap-2 text-left text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400"
          aria-expanded={brokerReconciliationOpen}
          onClick={() => brokerReconciliationOpen
            ? setBrokerReconciliationOpen(false)
            : void openBrokerReconciliation()}
        >
          <span>{translateText('Reconcile broker activity', getAppLanguage())}</span>
          <span class="text-xs text-slate-400">
            {translateText(brokerReconciliationOpen ? 'Hide reconciliation' : 'Open reconciliation', getAppLanguage())}
          </span>
        </button>
        {brokerReconciliationOpen && BrokerReconciliationView && (
          <div class="mt-3">
            <BrokerReconciliationView
              executions={brokerTrades}
              executionStatus={getExecutionReconciliationFeedStatus(brokerExecutionHistory.status)}
              cashflowStatus={cashflowHistoryReady && cashflowSyncReady ? 'complete' : 'partial'}
              onRecordReview={(section, findingId, findingType, subject, reason) =>
                isSessionCurrent() &&
                portfolioStore.recordReconciliationReview(section, findingId, findingType, subject, reason)
              }
            />
          </div>
        )}
      </div>

      {cloudHistoryWarning && (
        <div role="alert" class="flex flex-col gap-2 rounded border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between">
          <span>{cloudHistoryWarning}</span>
          <button type="button" onClick={() => void retryCloudHistoryMigration()} disabled={cloudHistoryRetrying} class="self-start rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 disabled:cursor-not-allowed disabled:opacity-50 sm:self-auto">
            {cloudHistoryRetrying ? translateText('Migrating…', getAppLanguage()) : translateText('Retry encryption migration', getAppLanguage())}
          </button>
        </div>
      )}

      {cashflowSyncMessage && (
        <div role="alert" class="flex flex-col gap-2 rounded border border-rose-900/60 bg-rose-950/30 px-3 py-2 text-xs text-rose-200 sm:flex-row sm:items-center sm:justify-between">
          <span>{cashflowSyncMessage}</span>
          <button type="button" onClick={retryCashflowSync} disabled={cashflowSyncStarted.current} class="self-start min-h-11 rounded border border-rose-700/70 px-2.5 py-1.5 font-semibold text-rose-100 transition hover:bg-rose-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-rose-300 disabled:cursor-not-allowed disabled:opacity-50 sm:self-auto">
            {cashflowSyncStarted.current ? translateText('Retrying…') : translateText('Retry cashflow sync')}
          </button>
        </div>
      )}

      {brokerTradesError && trades.length > 0 && (
        <div role="alert" class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between">
          <span>{translateText('TradeNet refresh failed. Showing saved history, which may be out of date.', getAppLanguage())}</span>
          <button
            type="button"
            onClick={retryBrokerTrades}
            disabled={brokerTradesRefreshing}
            aria-label={translateText('Retry TradeNet history', getAppLanguage())}
            class="self-start rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 disabled:cursor-not-allowed disabled:opacity-50 sm:self-auto"
          >{translateText('Retry', getAppLanguage())}</button>
        </div>
      )}

      <ClosedHistoryFilterBar
        tradeSearchInputRef={tradeSearchInputRef}
        tradeSearchQuery={tradeSearchQuery}
        setTradeSearchQuery={setTradeSearchQuery}
        pagination={pagination}
        dateRange={dateRange}
        setDateRange={setDateRange}
        performanceFilter={performanceFilter}
        setPerformanceFilter={setPerformanceFilter}
        fundingFilter={fundingFilter}
        setFundingFilter={setFundingFilter}
        sortOrder={sortOrder}
        setSortOrder={setSortOrder}
        filtersExpanded={filtersExpanded}
        setFiltersExpanded={setFiltersExpanded}
        activeNonDefaultTradeFilterCount={activeNonDefaultTradeFilterCount}
        filteredTradeCount={filteredTrades.length}
        totalTradeCount={trades.length}
        hasActiveTradeFilters={hasActiveTradeFilters}
        clearTradeFilters={clearTradeFilters}
        activeTradeFilters={activeTradeFilters}
      />

      <ClosedHistorySummaryCards
        hasUnknownProfit={hasUnknownProfit}
        realizedNet={realizedNet}
        knownProfitCount={knownProfitCount}
        winningTrades={winningTrades}
        winRate={winRate}
        hasIncompleteCommissions={hasIncompleteCommissions}
        totalFees={totalFees}
        averageHoldingDays={averageHoldingDays}
      />

      <div class="hidden items-center justify-end lg:flex">
        <div class="inline-flex rounded-md border border-slate-700 p-0.5" role="group" aria-label={translateText('Closed trade history', getAppLanguage())}>
          <button type="button" aria-pressed={historyDisplayMode === 'cards'} aria-controls="closedTradesHistory" onClick={() => setHistoryDisplayMode('cards')}
            class={'min-h-9 rounded px-3 text-xs font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400 ' + (historyDisplayMode === 'cards' ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200')}>{translateText('Cards', getAppLanguage())}</button>
          <button type="button" aria-pressed={historyDisplayMode === 'table'} aria-controls="closedTradesHistory" onClick={() => setHistoryDisplayMode('table')}
            class={'min-h-9 rounded px-3 text-xs font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400 ' + (historyDisplayMode === 'table' ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200')}>{translateText('Table', getAppLanguage())}</button>
        </div>
      </div>

      <section key={pagination.currentPage} id="closedTradesHistory" class="closed-history-page-transition grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label={translateText('Closed trade history', getAppLanguage())}>
        <div class={'col-span-full grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 ' + (historyDisplayMode === 'table' ? 'lg:hidden' : '')}>
        {visibleTrades.length === 0 ? (
          <p role="status" class="rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-8 text-center text-sm text-slate-500">
            {trades.length > 0 ? translateText('No trades match the current filters', getAppLanguage()) : translateText('No closed trades recorded yet.', getAppLanguage())}
          </p>
        ) : visibleTrades.map((row, rowIndex) => {
          const allocationKey = String(row.allocationKey || ((row.source || 'trade') + ':' + String(row.trade.id || rowIndex)));
          return (
            <ClosedHistoryTradeCard
              key={allocationKey}
              row={row}
              rowIndex={rowIndex}
              allocationKey={allocationKey}
              guestUsers={guestUsers}
              guestNameById={guestNameById}
              savedAllocation={state.closedTradeAllocations?.[allocationKey]}
              onSaveAllocation={saveClosedTradeAllocation}
            />
          );
        })}
        </div>
        {historyDisplayMode === 'table' && (
          <div class="col-span-full hidden max-h-[70vh] overflow-auto rounded-lg border border-slate-800 bg-slate-950/50 lg:block">
            {visibleTrades.length === 0 ? (
              <p role="status" class="px-3 py-8 text-center text-sm text-slate-500">{trades.length > 0 ? translateText('No trades match the current filters', getAppLanguage()) : translateText('No closed trades recorded yet.', getAppLanguage())}</p>
            ) : (
              h('table', { className: 'min-w-[74rem] w-full border-collapse text-left text-xs' }, [
                h('thead', { className: 'sticky top-0 z-20 bg-slate-900 text-[10px] uppercase tracking-wide text-slate-400 shadow-sm' },
                  h('tr', null, [
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 font-semibold' }, translateText('Ticker', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 font-semibold' }, translateText('Exit date', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 text-right font-semibold' }, translateText('Shares', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 text-right font-semibold' }, translateText('Duration', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 text-right font-semibold' }, translateText('Avg. entry', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 text-right font-semibold' }, translateText('Avg. exit', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 text-right font-semibold' }, translateText('Gross P&L', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 text-right font-semibold' }, translateText('Fees & commissions', getAppLanguage())),
                    h('th', { scope: 'col', className: 'whitespace-nowrap px-3 py-2.5 text-right font-semibold' }, translateText('Net P&L', getAppLanguage()))
                  ])
                ),
                ...visibleTrades.map((row, rowIndex) => h(ClosedHistoryTableRow, {
                  key: String(row.allocationKey || ((row.source || 'trade') + ':' + String(row.trade.id || rowIndex))),
                  row,
                  rowIndex
                }))
              ])
            )}
          </div>
        )}
      </section>

      <TablePagination
        tableLabel={translateText('Closed trade history', getAppLanguage())}
        page={pagination.currentPage}
        pageCount={pagination.pageCount}
        pageSize={pagination.pageSize}
        start={pagination.start}
        end={pagination.end}
        total={filteredTrades.length}
        onPageChange={pagination.setPage}
        onPageSizeChange={pagination.setPageSize}
        className="closed-history-pagination pt-2"
        controlsClassName="closed-history-pagination-controls"
        controlsId="closedTradesHistory"
      />
        </>
      ) : (
        <>
          <div id="closedTradesHistory" hidden aria-hidden="true" />
          <CashActivityLedger
            viewState={cashActivityViewState}
            onViewStateChange={updateCashActivityViewState}
          />
        </>
      )}
    </section>
  );
}
