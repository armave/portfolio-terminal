import { h } from 'preact';
import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { logSafeDiagnostic } from '../services/safeDiagnostics';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { useDeviceDisclosure } from '../ui/useDeviceDisclosure';
import { usePortfolioSelector, portfolioStore } from '../store/portfolioStore';
import { formatUSD } from '../utils/formatters';
import { formatRelativeTime } from '../utils/relativeTime';
import { getAppLanguage, translateText } from '../services/i18n';
import { emitUiEvent } from '../ui/uiEventBus';
import { listUsers, type AuthUser } from '../services/api';
import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
import { loadSavedHistory } from '../services/storage';
import { mergeBrokerExecutionHistory, preservePersistedBrokerFeeAllocations, resolveClosedTradeFeeBreakdown, resolveClosedTradeNetProfit } from '../domain/closedHistoryFees';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import { attributeClosedTradeExecutions } from '../domain/closedTradeAttribution';
import { resolveActiveTrancheMixInput } from '../domain/freedomPortfolio';
import { createFreedomMarginFeeAllocationInputKey } from '../domain/freedomMarginFees';
import { calculateBrokerExecutionMetrics } from '../domain/brokerExecutionMetrics';
import { DeskLoading } from './DeskLoading';
import { addBrokerEventListener, emitBrokerEvent, getLastExecutedTradesRefreshAt } from '../services/brokerEventBus';
import { TablePagination } from './TablePagination';
import { SearchClearButton } from './SearchClearButton';
import { DeskPageHeader } from './DeskPageHeader';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';
import { brokerExecutionHistoryReducer, createBrokerExecutionHistoryState } from '../domain/brokerExecutionHistoryState';
import { getExecutionReconciliationFeedStatus } from '../domain/brokerTransactionReconciliation';
import { buildClosedHistoryRows, filterClosedHistoryRows, sortClosedHistoryRows, summarizeClosedHistoryRows } from '../features/trades/closedHistoryRows';
import { InfoTooltip } from './InfoTooltip';
import { areTradesDeskPortfolioSelectionsEqual, selectTradesDeskPortfolioState } from '../features/trades/tradesDeskStateSelectors';
import type {
  ClosedHistoryDateRange,
  ClosedHistoryFundingFilter,
  ClosedHistoryPerformanceFilter,
  ClosedHistorySortOrder,
  ClosedHistoryTradeLike,
  ClosedTradeRecord
} from '../features/trades/closedHistoryRows';
import type { ClosedTradeAllocation } from '../types/portfolio';
import { useDelayedActivityVisibility, WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS } from '../ui/delayedActivityVisibility';
import { OperationActivityIndicator } from './OperationActivityIndicator';
import {
  CashActivityLedger,
  createInitialCashActivityLedgerViewState,
  type CashActivityLedgerViewState
} from './CashActivityLedger';

const brokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');
const normalizeBrokerExecutions = (value: unknown): FreedomExecutedTrade[] =>
  brokerAdapter.normalizeExecutions(value).data;

type ClosedHistoryLocale = 'ru-RU' | 'en-US' | 'en-GB';

const closedTradeDateFormatters = new Map<ClosedHistoryLocale, Intl.DateTimeFormat>();
const closedTradeTimestampFormatters = new Map<ClosedHistoryLocale, Intl.DateTimeFormat>();
const closedTradePriceFormatters = new Map<Exclude<ClosedHistoryLocale, 'en-GB'>, Intl.NumberFormat>();
const closedTradeQuantityFormatters = new Map<Exclude<ClosedHistoryLocale, 'en-GB'>, Intl.NumberFormat>();
const closedTradeMoneyFormatters = new Map<string, Intl.NumberFormat | null>();

function getClosedTradeDateFormatter(locale: ClosedHistoryLocale): Intl.DateTimeFormat {
  let formatter = closedTradeDateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      day: '2-digit',
      month: 'short',
      year: '2-digit'
    });
    closedTradeDateFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradeTimestampFormatter(locale: Exclude<ClosedHistoryLocale, 'en-GB'>): Intl.DateTimeFormat {
  let formatter = closedTradeTimestampFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short'
    });
    closedTradeTimestampFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradePriceFormatter(locale: Exclude<ClosedHistoryLocale, 'en-GB'>): Intl.NumberFormat {
  let formatter = closedTradePriceFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4
    });
    closedTradePriceFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradeQuantityFormatter(locale: Exclude<ClosedHistoryLocale, 'en-GB'>): Intl.NumberFormat {
  let formatter = closedTradeQuantityFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      maximumFractionDigits: 4
    });
    closedTradeQuantityFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradeMoneyFormatter(
  locale: Exclude<ClosedHistoryLocale, 'en-GB'>,
  currency: string
): Intl.NumberFormat | null {
  const key = `${locale}:${currency}`;
  if (closedTradeMoneyFormatters.has(key)) return closedTradeMoneyFormatters.get(key) ?? null;
  try {
    const formatter = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      maximumFractionDigits: 2
    });
    closedTradeMoneyFormatters.set(key, formatter);
    if (closedTradeMoneyFormatters.size > 64) {
      const oldestKey = closedTradeMoneyFormatters.keys().next().value;
      if (oldestKey) closedTradeMoneyFormatters.delete(oldestKey);
    }
    return formatter;
  } catch {
    closedTradeMoneyFormatters.set(key, null);
    return null;
  }
}

function getClosedHistoryNumberLocale(): Exclude<ClosedHistoryLocale, 'en-GB'> {
  return getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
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


function getClosedTradeDate(trade: ClosedHistoryTradeLike): Date | null {
  const rawDate = trade?.exitDate || trade?.sellDate || trade?.closedAt || trade?.date;
  let closedDate: Date | null = null;
  if (typeof rawDate === 'number') closedDate = new Date(rawDate);
  else if (typeof rawDate === 'string') {
    const parsed = Date.parse(rawDate);
    if (!Number.isNaN(parsed)) closedDate = new Date(parsed);
  }
  return closedDate && !Number.isNaN(closedDate.getTime()) ? closedDate : null;
}

function getClosedTradeDurationDays(trade: ClosedHistoryTradeLike): number | null {
  const rawDuration = trade?.holdingDays ?? trade?.daysHeld;
  let durationDays = rawDuration == null ? null : Number(rawDuration);
  if (durationDays !== null && (!Number.isFinite(durationDays) || durationDays < 0)) durationDays = null;
  const buyDate = trade.buyDate ?? trade.purchaseDate;
  const sellDate = trade.sellDate ?? trade.exitDate;
  if (
    (durationDays === null || durationDays <= 0) &&
    buyDate !== null && buyDate !== undefined &&
    sellDate !== null && sellDate !== undefined
  ) {
    const buyTime = new Date(buyDate).getTime();
    const sellTime = new Date(sellDate).getTime();
    if (!Number.isNaN(buyTime) && !Number.isNaN(sellTime)) {
      durationDays = Math.max(0, (sellTime - buyTime) / 86_400_000);
    }
  }
  return durationDays;
}

function formatClosedTradeDuration(durationDays: number | null): string {
  if (durationDays === null) return '—';
  return durationDays < 1
    ? Math.round(durationDays * 24) + ' ' + translateText('hrs', getAppLanguage())
    : durationDays.toFixed(1) + ' ' + translateText('days', getAppLanguage());
}

function formatClosedTradeDate(date: Date | null): string {
  return date
    ? getClosedTradeDateFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-GB').format(date)
    : translateText('Unknown', getAppLanguage());
}

function formatClosedTradePrice(value: unknown, currency: unknown): string {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return '—';
  const formatted = getClosedTradePriceFormatter(getClosedHistoryNumberLocale()).format(numeric);
  const currencyCode = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  return currencyCode ? `${formatted} ${currencyCode}` : formatted;
}

function formatClosedTradeTimestamp(value: string | number | null): string {
  if (value === null || value === undefined || value === '') return '—';
  const milliseconds = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(milliseconds)) return '—';
  return getClosedTradeTimestampFormatter(getClosedHistoryNumberLocale()).format(new Date(milliseconds));
}

function formatClosedTradeQuantity(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return getClosedTradeQuantityFormatter(getClosedHistoryNumberLocale()).format(value);
}

function formatClosedTradeMoney(value: number | null, currency: string): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const normalizedCurrency = String(currency || '').trim().toUpperCase();
  if (!normalizedCurrency) return '—';
  if (normalizedCurrency === 'USD') return formatUSD(value);
  return getClosedTradeMoneyFormatter(getClosedHistoryNumberLocale(), normalizedCurrency)?.format(value) ?? '—';
}

function ClosedTradeComparisonDetails({
  saleExecutions
}: {
  saleExecutions: ClosedTradeRecord['saleExecutions'];
}) {
  if (saleExecutions.length === 0) return null;

  return (
    <details class="rounded-md border border-slate-800 bg-slate-950/50 p-2">
      <summary class="flex min-h-9 cursor-pointer items-center justify-between gap-2 text-[11px] font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
        <span>{translateText('Execution and FIFO details', getAppLanguage())}</span>
        <span class="shrink-0 font-normal text-slate-500">
          {translateText('Sell executions ({count})', getAppLanguage()).replace('{count}', String(saleExecutions.length))}
        </span>
      </summary>
      <div class="mt-2 grid grid-cols-1 gap-3 xl:grid-cols-2">
        {saleExecutions.map((execution) => (
          <section key={execution.executionId} class="min-w-0 rounded border border-slate-800 bg-slate-900/60 p-2.5">
            <div class="flex min-w-0 flex-wrap items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Execution ID', getAppLanguage())}</p>
                <code class="mt-1 block break-all text-[10px] text-slate-300">{execution.executionId || '—'}</code>
              </div>
              <div class="shrink-0 text-right">
                <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Executed at', getAppLanguage())}</p>
                <p class="mt-1 text-[10px] text-slate-300">{formatClosedTradeTimestamp(execution.executedAt)}</p>
              </div>
            </div>
            <div class="mt-2 grid grid-cols-2 gap-2 text-[10px] sm:grid-cols-3">
              <div><p class="text-slate-500">{translateText('Sold shares', getAppLanguage())}</p><p class="mt-0.5 font-mono tabular-nums text-slate-200">{formatClosedTradeQuantity(execution.quantity)}</p></div>
              <div><p class="text-slate-500">{translateText('Sell price', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.price, execution.currency)}</p></div>
              <div><p class="text-slate-500">{translateText('Broker-reported gross P&L', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.brokerReportedGrossProfit, execution.currency)}</p></div>
              <div><p class="text-slate-500">{translateText('Sell commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.sellCommission, execution.sellCommissionCurrency)}</p></div>
              <div><p class="text-slate-500">{translateText('Allocated buy commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedBuyCommission === null ? '—' : formatUSD(execution.allocatedBuyCommission)}</p></div>
              <div><p class="text-slate-500">{translateText('Allocated financing', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedFinancingFee === null ? '—' : formatUSD(execution.allocatedFinancingFee)}</p></div>
            </div>
            <div class="mt-3 border-t border-slate-800 pt-2">
              <h4 class="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{translateText('FIFO-matched purchase lots', getAppLanguage())}</h4>
              {execution.matchedLots.length > 0 ? (
                <div class="mt-2 space-y-2">
                  {execution.matchedLots.map((lot) => (
                    <div key={lot.sourceExecutionId} class="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 rounded bg-slate-950/60 p-2 text-[10px] sm:grid-cols-3">
                      <div class="col-span-2 min-w-0 sm:col-span-3">
                        <p class="text-slate-500">{translateText('Purchase execution', getAppLanguage())}</p>
                        <code class="mt-0.5 block break-all text-slate-300">{lot.sourceExecutionId || '—'}</code>
                      </div>
                      <div><p class="text-slate-500">{translateText('Purchased at', getAppLanguage())}</p><p class="mt-0.5 text-slate-200">{formatClosedTradeTimestamp(lot.purchasedAt)}</p></div>
                      <div><p class="text-slate-500">{translateText('Shares matched', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(lot.quantity)}</p></div>
                      <div><p class="text-slate-500">{translateText('Purchase price', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(lot.purchasePrice, lot.currency)}</p></div>
                      <div><p class="text-slate-500">{translateText('Funding', getAppLanguage())}</p><p class="mt-0.5 text-slate-200">{translateText(lot.fundingType, getAppLanguage())}</p></div>
                      <div class="col-span-2 sm:col-span-2"><p class="text-slate-500">{translateText('Cash / margin shares', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(lot.cashQuantity)} / {formatClosedTradeQuantity(lot.marginQuantity)}</p></div>
                    </div>
                  ))}
                </div>
              ) : (
                <p class="mt-2 text-[10px] text-slate-500">{translateText('No FIFO purchase lots are available in the loaded history.', getAppLanguage())}</p>
              )}
              {typeof execution.unmatchedQuantity === 'number' && Number.isFinite(execution.unmatchedQuantity) && execution.unmatchedQuantity > 0 && (
                <p class="mt-2 text-[10px] text-amber-300" role="status">
                  {translateText('Unmatched shares', getAppLanguage())}: {formatClosedTradeQuantity(execution.unmatchedQuantity)}
                </p>
              )}
            </div>
          </section>
        ))}
      </div>
    </details>
  );
}

function ClosedTradeAllocationControls({
  row,
  rowIndex,
  guestUsers,
  guestNameById,
  savedAllocation,
  compact = false
}: {
  row: ClosedTradeRecord;
  rowIndex: number;
  guestUsers: AuthUser[];
  guestNameById: Map<string, string>;
  savedAllocation?: Partial<ClosedTradeAllocation>;
  compact?: boolean;
}) {
  const trade = row.trade;
  const allocationType = row.allocationType || 'margin';
  const assignedGuests: Array<{ guestId: string; quantity: number }> = row.guestAllocations || [];
  const allocationKey = String(row.allocationKey || ((row.source || 'trade') + ':' + String(trade.id || rowIndex)));
  const rawRowQuantity = trade.shares;
  const parsedRowQuantity = rawRowQuantity === null || rawRowQuantity === undefined
    ? Number.NaN
    : Number(rawRowQuantity);
  const hasKnownQuantity = Number.isFinite(parsedRowQuantity) && parsedRowQuantity >= 0;
  const rowQuantity = hasKnownQuantity ? parsedRowQuantity : 0;
  const ticker = String(trade.ticker || 'Trade');
  if (!hasKnownQuantity) {
    return (
      <div class={`flex flex-col gap-1.5 text-[10px] ${compact ? 'items-stretch' : 'items-center'}`} role="status">
        <span class="text-amber-300">
          {translateText('Funding allocation cannot be changed because the trade quantity is unknown.', getAppLanguage())}
        </span>
        {assignedGuests.length > 0 && assignedGuests.map((assignment) => (
          <span key={assignment.guestId} class="text-[10px] text-cyan-300">
            {guestNameById.get(assignment.guestId) || assignment.guestId.slice(0, 8)} · {formatClosedTradeQuantity(assignment.quantity)}
          </span>
        ))}
      </div>
    );
  }
  const selectedGuestId = savedAllocation
    ? String(savedAllocation.guestId || '')
    : assignedGuests.length === 1 ? assignedGuests[0].guestId : '';
  const persistAllocation = (fundingType: 'cash' | 'margin' | 'mix', cashValue: number, guestId = selectedGuestId) => {
    const cashQuantity = fundingType === 'cash' ? rowQuantity
      : fundingType === 'margin' ? 0
        : Math.min(rowQuantity, Math.max(0, Number(cashValue) || 0));
    emitBrokerEvent('broker:set-closed-trade-allocation', {
      rowId: allocationKey,
      allocation: {
        fundingType,
        cashQuantity,
        marginQuantity: Math.max(0, rowQuantity - cashQuantity),
        guestId: fundingType === 'margin' ? '' : guestId
      }
    });
  };
  const updateMixCash = (value: string) => persistAllocation(
    'mix',
    resolveActiveTrancheMixInput(value, rowQuantity, row.cashQuantity)
  );
  const updateMixMargin = (value: string) => persistAllocation(
    'mix',
    rowQuantity - resolveActiveTrancheMixInput(value, rowQuantity, row.marginQuantity)
  );
  const buttonBase = compact
    ? 'inline-flex min-h-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold'
    : 'inline-flex min-h-11 min-w-11 items-center justify-center rounded px-2 py-1 text-[10px] font-bold';
  const groupClass = compact
    ? 'flex w-full rounded-md border border-slate-700 p-0.5'
    : 'inline-flex rounded-md border border-slate-700 p-0.5';

  return (
    <div class={`flex flex-col gap-1.5 ${compact ? 'items-stretch' : 'items-center'}`}>
      <div class={groupClass} role="group" aria-label={translateText('Funding type for trade', getAppLanguage()) + ' ' + ticker}>
        <button type="button" aria-pressed={allocationType === 'cash'} onClick={() => persistAllocation('cash', rowQuantity)} class={buttonBase + (allocationType === 'cash' ? ' bg-cyan-950 text-cyan-300' : ' text-slate-500 hover:text-slate-300')}>{translateText('Cash', getAppLanguage())}</button>
        <button type="button" aria-pressed={allocationType === 'margin'} onClick={() => persistAllocation('margin', 0, '')} class={buttonBase + (allocationType === 'margin' ? ' bg-amber-950 text-amber-300' : ' text-slate-500 hover:text-slate-300')}>{translateText('Margin', getAppLanguage())}</button>
        <button type="button" aria-pressed={allocationType === 'mix'} onClick={() => persistAllocation('mix', allocationType === 'cash' ? rowQuantity : row.cashQuantity)} class={buttonBase + (allocationType === 'mix' ? ' bg-violet-950 text-violet-300' : ' text-slate-500 hover:text-slate-300')}>{translateText('Mix', getAppLanguage())}</button>
      </div>
      {allocationType === 'mix' && (
        <div class={`flex items-center justify-center gap-2 rounded border border-slate-800 bg-slate-950/70 p-1.5 font-sans ${compact ? 'w-full flex-wrap' : ''}`}>
          <label class="inline-flex items-center gap-1 text-[10px] font-semibold text-cyan-300">
            {translateText('Cash shares', getAppLanguage())}
            <input aria-label={ticker + ' ' + translateText('cash shares', getAppLanguage())} type="number" min="0" max={rowQuantity} step="any" value={row.cashQuantity} onBlur={(event) => updateMixCash((event.currentTarget as HTMLInputElement).value)} class="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-1 text-right text-[10px] text-slate-100"  {...nonAuthFieldProps}/>
          </label>
          <label class="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-300">
            {translateText('Margin shares', getAppLanguage())}
            <input aria-label={ticker + ' ' + translateText('margin shares', getAppLanguage())} type="number" min="0" max={rowQuantity} step="any" value={row.marginQuantity} onBlur={(event) => updateMixMargin((event.currentTarget as HTMLInputElement).value)} class="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-1 text-right text-[10px] text-slate-100"  {...nonAuthFieldProps}/>
          </label>
        </div>
      )}
      {row.cashQuantity > 0 ? (
        <select aria-label={translateText('Guest for cash shares', getAppLanguage()) + ' ' + ticker} value={selectedGuestId} onChange={(event) => persistAllocation(allocationType, row.cashQuantity, (event.currentTarget as HTMLSelectElement).value)} class={`max-w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-center text-[10px] text-slate-200 ${compact ? 'w-full' : 'max-w-[11rem]'}`} {...nonAuthFieldProps}>
          <option value="">{translateText('Unassigned', getAppLanguage())}</option>
          {selectedGuestId && !guestUsers.some((user) => user.id === selectedGuestId) && <option value={selectedGuestId}>{translateText('Guest unavailable', getAppLanguage())}</option>}
          {guestUsers.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
        </select>
      ) : <span class="text-[10px] text-slate-400">{translateText('No cash allocation', getAppLanguage())}</span>}
      {assignedGuests.length > 0 && !savedAllocation && assignedGuests.map((assignment) => (
        <span key={assignment.guestId} class="text-[10px] text-cyan-300">
          {guestNameById.get(assignment.guestId) || assignment.guestId.slice(0, 8)} · {Number(assignment.quantity).toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 4 })}
        </span>
      ))}
    </div>
  );
}

export function ClosedHistoryDesk({ accountId, canViewCashActivity = false, isSessionCurrent = () => true, isWorkspaceSyncReady, isActive = true, reconciliationRequestId = 0 }: { accountId: string; canViewCashActivity?: boolean; isSessionCurrent?: () => boolean; isWorkspaceSyncReady: boolean; isActive?: boolean; reconciliationRequestId?: number }) {
  const [brokerExecutionHistory, dispatchBrokerExecutionHistory] = useReducer(
    brokerExecutionHistoryReducer<FreedomExecutedTrade>,
    undefined,
    () => createBrokerExecutionHistoryState(loadInitialBrokerExecutions(), [], true)
  );
  const brokerTrades = brokerExecutionHistory.trades;
  const state = usePortfolioSelector(selectTradesDeskPortfolioState, areTradesDeskPortfolioSelectionsEqual);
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
    emitUiEvent('portfolio:page-data-demand', { view: 'CLOSED_HISTORY', trigger: 'section', section: 'cash-activity' });
  }, [isActive, showCashActivity, isWorkspaceSyncReady]);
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
    emitUiEvent('portfolio:page-data-demand', { view: 'CLOSED_HISTORY', trigger: 'section', section: 'broker-reconciliation' });
    if (BrokerReconciliationView) return;
    void import('./BrokerTransactionReconciliation')
      .then(module => setBrokerReconciliationView(() => module.BrokerTransactionReconciliationPanel))
      .catch(() => setBrokerReconciliationOpen(false));
  };
  useEffect(() => {
    if (!isActive || reconciliationRequestId <= 0) return;
    emitUiEvent('portfolio:page-data-demand', { view: 'CLOSED_HISTORY', trigger: 'section', section: 'broker-reconciliation' });
    setBrokerReconciliationOpen(true);
    if (BrokerReconciliationView) return;
    void import('./BrokerTransactionReconciliation')
      .then(module => setBrokerReconciliationView(() => module.BrokerTransactionReconciliationPanel))
      .catch(() => setBrokerReconciliationOpen(false));
  }, [reconciliationRequestId, isActive]);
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
    emitUiEvent('portfolio:page-data-demand', {
      view: 'CLOSED_HISTORY',
      trigger: 'navigation',
      resolve: (success) => {
        if (active && isSessionCurrent()) reportClosedHistorySync(success);
      }
    });
    return () => { active = false; };
  }, [isActive, isWorkspaceSyncReady, cashflowHistoryReady, brokerTradesLoading, brokerTradesRefreshing]);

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
      // Compare the complete normalized execution history, not a subset of
      // display fields. Incoming closed-trade metadata must sync just like cashflows.
      const fingerprint = (rows: FreedomExecutedTrade[]) => JSON.stringify(rows);
      if (fingerprint(current) !== fingerprint(normalized)) {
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
  const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
  const lastBrokerRefreshText = lastBrokerRefreshAt
    ? getClosedTradeTimestampFormatter(locale === 'ru-RU' ? 'ru-RU' : 'en-US').format(new Date(lastBrokerRefreshAt))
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

      <section class="rounded-lg border border-slate-800 bg-slate-950/30 px-3 py-3" aria-label={translateText('Trade history filters', getAppLanguage())}>
        <div class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:grid-cols-5">
          <div class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
            <label htmlFor="closedHistorySearch">{translateText('Search ticker', getAppLanguage())}</label>
            <div class="relative">
              <input id="closedHistorySearch" ref={tradeSearchInputRef} type="search" value={tradeSearchQuery} onInput={(event) => { setTradeSearchQuery((event.currentTarget as HTMLInputElement).value); pagination.setPage(1); }} placeholder={translateText('Search ticker or symbol', getAppLanguage())} class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2.5 pr-9 text-xs font-normal normal-case tracking-normal text-slate-100 placeholder:text-slate-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400" {...nonAuthTextFieldProps}/>
              <SearchClearButton value={tradeSearchQuery} inputRef={tradeSearchInputRef} onClear={() => { setTradeSearchQuery(''); pagination.setPage(1); }} />
            </div>
          </div>
          <button type="button" class="inline-flex min-h-11 items-center justify-center gap-2 rounded border border-slate-700 px-3 text-xs font-semibold text-slate-200 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400 sm:hidden"
            aria-expanded={filtersExpanded} aria-controls="closedHistoryFilterControls"
            aria-label={translateText('{count} active filters', getAppLanguage()).replace('{count}', String(activeNonDefaultTradeFilterCount))}
            onClick={() => setFiltersExpanded(!filtersExpanded)}>
            <span>{translateText('Filters', getAppLanguage())}</span>
            <span class="min-w-5 rounded bg-slate-800 px-1.5 py-0.5 font-mono tabular-nums text-slate-200">{activeNonDefaultTradeFilterCount}</span>
          </button>
          <div id="closedHistoryFilterControls"
            class={filtersExpanded ? 'col-span-2 grid grid-cols-1 gap-2 sm:col-span-4 sm:grid-cols-4' : 'col-span-2 hidden grid-cols-1 gap-2 sm:col-span-4 sm:grid sm:grid-cols-4'}>
            <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              {translateText('Date range', getAppLanguage())}
              <select id="closedHistoryDateRange" value={dateRange} onChange={(event) => { setDateRange((event.currentTarget as HTMLSelectElement).value as ClosedHistoryDateRange); pagination.setPage(1); }} class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400" {...nonAuthFieldProps}>
                <option value="all">{translateText('All time', getAppLanguage())}</option><option value="7d">{translateText('Last 7 days', getAppLanguage())}</option><option value="30d">{translateText('Last 30 days', getAppLanguage())}</option><option value="90d">{translateText('Last 90 days', getAppLanguage())}</option><option value="year">{translateText('This year', getAppLanguage())}</option>
              </select>
            </label>
            <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              {translateText('Performance', getAppLanguage())}
              <select id="closedHistoryPerformance" value={performanceFilter} onChange={(event) => { setPerformanceFilter((event.currentTarget as HTMLSelectElement).value as ClosedHistoryPerformanceFilter); pagination.setPage(1); }} class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400" {...nonAuthFieldProps}>
                <option value="all">{translateText('All performance', getAppLanguage())}</option><option value="profitable">{translateText('Profitable', getAppLanguage())}</option><option value="losing">{translateText('Losing', getAppLanguage())}</option><option value="breakeven">{translateText('Breakeven', getAppLanguage())}</option><option value="unknown">{translateText('Unknown P&L', getAppLanguage())}</option>
              </select>
            </label>
            <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              {translateText('Funding', getAppLanguage())}
              <select id="closedHistoryFunding" value={fundingFilter} onChange={(event) => { setFundingFilter((event.currentTarget as HTMLSelectElement).value as ClosedHistoryFundingFilter); pagination.setPage(1); }} class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400" {...nonAuthFieldProps}>
                <option value="all">{translateText('All funding', getAppLanguage())}</option><option value="cash">{translateText('Cash', getAppLanguage())}</option><option value="margin">{translateText('Margin', getAppLanguage())}</option><option value="mix">{translateText('Mix', getAppLanguage())}</option>
              </select>
            </label>
            <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              {translateText('Sort by', getAppLanguage())}
              <select id="closedHistorySort" value={sortOrder} onChange={(event) => { setSortOrder((event.currentTarget as HTMLSelectElement).value as ClosedHistorySortOrder); pagination.setPage(1); }} class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs font-normal normal-case tracking-normal text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400" {...nonAuthFieldProps}>
                <option value="newest">{translateText('Newest first', getAppLanguage())}</option><option value="oldest">{translateText('Oldest first', getAppLanguage())}</option><option value="profit-high">{translateText('Highest net P&L', getAppLanguage())}</option><option value="profit-low">{translateText('Lowest net P&L', getAppLanguage())}</option><option value="largest">{translateText('Largest position', getAppLanguage())}</option>
              </select>
            </label>
          </div>
        </div>
        <div class="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <p class="text-slate-400">{translateText('Summary reflects current filters', getAppLanguage())}</p>
          <div class="flex items-center gap-3">
            <span class="font-mono tabular-nums text-slate-300">{filteredTrades.length} / {trades.length} {translateText('records', getAppLanguage())}</span>
            {hasActiveTradeFilters && <button type="button" onClick={clearTradeFilters} class="min-h-9 rounded border border-slate-700 px-3 font-semibold text-slate-300 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">{translateText('Clear filters', getAppLanguage())}</button>}
          </div>
        </div>
        {activeTradeFilters.length > 0 && (
          <div class="history-filter-chip-list" role="group" aria-label={translateText('Active filters', getAppLanguage())}>
            {activeTradeFilters.map((filter) => (
              <button
                key={filter.key}
                type="button"
                class="history-filter-chip cursor-pointer transition hover:border-purple-500/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-300"
                aria-label={translateText('Remove filter', getAppLanguage()) + ': ' + filter.label}
                onClick={filter.remove}
              >
                <span>{filter.label}</span>
                <span class="ml-1 shrink-0" aria-hidden="true">×</span>
              </button>
            ))}
            <button
              type="button"
              onClick={clearTradeFilters}
              class="min-h-8 rounded border border-slate-700 px-3 text-[10px] font-semibold text-slate-300 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-300"
            >
              {translateText('Clear all', getAppLanguage())}
            </button>
          </div>
        )}
      </section>

      <div class="grid grid-cols-2 gap-2 lg:grid-cols-4 text-center" role="group" aria-label={translateText('Closed trade performance summary', getAppLanguage())}>
        <div class="rounded-lg border border-slate-800 bg-slate-950/50 p-3 flex flex-col justify-center">
          <div class="flex items-center gap-1">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{translateText(hasUnknownProfit ? 'Known net P&L' : 'Realized net P&L', getAppLanguage())}</div>
            {hasUnknownProfit && <InfoTooltip label={translateText('Known net P&L', getAppLanguage())}>{translateText('Unknown or incomplete trade results are excluded from the net P&L total and win rate.', getAppLanguage())}</InfoTooltip>}
          </div>
          <div class={`mt-1 font-mono text-lg font-bold ${realizedNet >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
            {knownProfitCount === 0 ? '—' : (realizedNet >= 0 ? '+' : '−') + formatUSD(Math.abs(realizedNet))}
          </div>
        </div>
        <div class="rounded-lg border border-slate-800 bg-slate-950/50 p-3 flex flex-col justify-center">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{translateText('Win rate', getAppLanguage())}</div>
          <div class="mt-1 font-mono text-lg font-bold text-white">{knownProfitCount === 0 ? '—' : winRate.toFixed(1) + '%'}</div>
          <div class="text-[10px] text-slate-500">{translateText(`${winningTrades} of ${knownProfitCount} records with known profit profitable`, getAppLanguage())}</div>
        </div>
        <div class="rounded-lg border border-slate-800 bg-slate-950/50 p-3 flex flex-col justify-center">
          <div class="flex items-center gap-1">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{translateText('Fees & commissions', getAppLanguage())}</div>
            {hasIncompleteCommissions && <InfoTooltip label={translateText('Fees & commissions', getAppLanguage())}>{translateText('Known fees and commissions are a lower bound; missing fee or commission inputs may increase actual costs.', getAppLanguage())}</InfoTooltip>}
          </div>
          <div class="mt-1 font-mono text-lg font-bold text-slate-200">{hasIncompleteCommissions ? '≥' : ''}{formatUSD(totalFees)}</div>
        </div>
        <div class="rounded-lg border border-slate-800 bg-slate-950/50 p-3 flex flex-col justify-center">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{translateText('Avg. holding time', getAppLanguage())}</div>
          <div class="mt-1 font-mono text-lg font-bold text-slate-200">{averageHoldingDays === null ? '—' : averageHoldingDays.toFixed(1) + ' ' + translateText('days', getAppLanguage())}</div>
        </div>
      </div>
      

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
          const trade = row.trade;
          const closedDate = getClosedTradeDate(trade);
          const durationDays = getClosedTradeDurationDays(trade);
          const profit = typeof row.profit === 'number' && Number.isFinite(row.profit) ? row.profit : null;
          const profitText = profit === null
            ? '—'
            : (row.profitIsUpperBound === true ? '≤ ' : '') + (profit >= 0 ? '+' : '−') + formatUSD(Math.abs(profit));
          const profitTone = profit === null || row.profitIsUpperBound === true
            ? 'text-amber-300'
            : profit >= 0 ? 'text-emerald-400' : 'text-rose-400';
          const profitAccent = profit === null || row.profitIsUpperBound === true || profit === 0
            ? 'border-l-2 border-l-slate-700'
            : profit > 0 ? 'border-l-2 border-l-emerald-500/80' : 'border-l-2 border-l-rose-500/80';
          const grossProfit = typeof row.grossProfit === 'number' && Number.isFinite(row.grossProfit)
            ? row.grossProfit
            : null;
          const allocationKey = String(row.allocationKey || ((row.source || 'trade') + ':' + String(trade.id || rowIndex)));
          const sourceLabel = row.source === 'tradenet' ? 'TradeNet' : translateText('App records', getAppLanguage());
          const saleExecutions = row.saleExecutions ?? [];
          return (
            <article key={allocationKey} class={`min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 p-3 ${profitAccent}`}>
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <h2 class="font-semibold text-white">{String(trade.ticker || '—').replace('.US', '')}</h2>
                  <p class="mt-0.5 text-[10px] text-slate-500">{formatClosedTradeDate(closedDate)} · {sourceLabel}</p>
                  {closedDate && <p class="mt-0.5 text-[10px] text-slate-500">{formatRelativeTime(closedDate)}</p>}
                </div>
                <div class="shrink-0 text-right">
                  <p class="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{translateText('Net P&L', getAppLanguage())}</p>
                  <p class={`mt-0.5 font-mono text-base font-bold tabular-nums ${profitTone}`}>{profitText}</p>
                   {row.profitIsUpperBound === true
                     ? <p class="mt-1 max-w-56 text-[10px] leading-relaxed text-amber-300">{translateText('Upper bound: some fee or commission inputs are missing; actual net P&L may be lower.', getAppLanguage())}</p>
                     : profit === null
                       ? <p class="mt-1 max-w-56 text-[10px] leading-relaxed text-slate-500">{translateText('Net P&L unavailable because required trade or cost-basis data is incomplete.', getAppLanguage())}</p>
                       : null}
                </div>
              </div>
              <div class="mt-3 grid grid-cols-2 gap-2 border-t border-slate-800 pt-3 text-xs">
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Shares', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{trade.shares ?? '—'}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Duration', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeDuration(durationDays)}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Avg. entry', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradePrice(row.entryPrice, row.priceCurrency)}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Avg. exit', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradePrice(row.exitPrice, row.priceCurrency)}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Gross P&L', getAppLanguage())}</p><p class={grossProfit === null ? 'mt-0.5 font-mono text-slate-500' : grossProfit >= 0 ? 'mt-0.5 font-mono text-emerald-400' : 'mt-0.5 font-mono text-rose-400'}>{grossProfit === null ? '—' : (grossProfit >= 0 ? '+' : '−') + formatUSD(Math.abs(grossProfit))}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Fees', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{row.fees == null ? '—' : formatUSD(Number(row.fees))}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Commissions', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{row.commissionsKnown === false ? '—' : row.commissionsComplete === false ? '≥' : ''}{row.commissionsKnown === false ? '' : formatUSD(Number(row.commissions ?? 0))}</p></div>
              </div>
              {saleExecutions.length > 0 && (
                <details class="mt-3 border-t border-slate-800 pt-2" data-testid="closed-trade-execution-details">
                  <summary class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
                    <span>{translateText('Execution and FIFO details', getAppLanguage())}</span>
                    <span class="shrink-0 text-[10px] font-normal text-slate-500">
                      {translateText('Sell executions ({count})', getAppLanguage()).replace('{count}', String(saleExecutions.length))}
                    </span>
                  </summary>
                  <div class="mt-2 space-y-3">
                    <p class="text-[10px] leading-relaxed text-slate-500">
                      {translateText('These details show source executions and the existing FIFO matches; they do not change accounting.', getAppLanguage())}
                    </p>
                    {saleExecutions.map((execution) => (
                      <section key={execution.executionId} class="min-w-0 rounded-md border border-slate-800 bg-slate-900/50 p-2.5">
                        <div class="flex min-w-0 flex-wrap items-start justify-between gap-2">
                          <div class="min-w-0">
                            <p class="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{translateText('Execution ID', getAppLanguage())}</p>
                            <code class="mt-1 block break-all text-[10px] text-slate-300">{execution.executionId || '—'}</code>
                          </div>
                          <div class="shrink-0 text-right">
                            <p class="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{translateText('Executed at', getAppLanguage())}</p>
                            <p class="mt-1 text-[10px] text-slate-300">{formatClosedTradeTimestamp(execution.executedAt)}</p>
                          </div>
                        </div>
                        <div class="mt-2 grid grid-cols-2 gap-2 text-[10px] sm:grid-cols-3">
                          <div><p class="text-slate-500">{translateText('Sold shares', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(execution.quantity)}</p></div>
                          <div><p class="text-slate-500">{translateText('Sell price', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.price, execution.currency)}</p></div>
                          <div><p class="text-slate-500">{translateText('Broker-reported gross P&L', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.brokerReportedGrossProfit, execution.currency)}</p></div>
                          <div><p class="text-slate-500">{translateText('Sell commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.sellCommission, execution.sellCommissionCurrency)}</p></div>
                          <div><p class="text-slate-500">{translateText('Allocated buy commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedBuyCommission === null ? '—' : formatUSD(execution.allocatedBuyCommission)}</p></div>
                          <div><p class="text-slate-500">{translateText('Allocated financing', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedFinancingFee === null ? '—' : formatUSD(execution.allocatedFinancingFee)}</p></div>
                        </div>
                        <div class="mt-3 border-t border-slate-800 pt-2">
                          <h4 class="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{translateText('FIFO-matched purchase lots', getAppLanguage())}</h4>
                          {Array.isArray(execution.matchedLots) && execution.matchedLots.length > 0 ? (
                            <div class="mt-2 space-y-2">
                              {execution.matchedLots.map((lot) => (
                                <div key={lot.sourceExecutionId} class="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 rounded bg-slate-950/60 p-2 text-[10px] sm:grid-cols-3">
                                  <div class="col-span-2 min-w-0 sm:col-span-3">
                                    <p class="text-slate-500">{translateText('Purchase execution', getAppLanguage())}</p>
                                    <code class="mt-0.5 block break-all text-slate-300">{lot.sourceExecutionId || '—'}</code>
                                  </div>
                                  <div><p class="text-slate-500">{translateText('Purchased at', getAppLanguage())}</p><p class="mt-0.5 text-slate-200">{formatClosedTradeTimestamp(lot.purchasedAt)}</p></div>
                                  <div><p class="text-slate-500">{translateText('Shares matched', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(lot.quantity)}</p></div>
                                  <div><p class="text-slate-500">{translateText('Purchase price', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(lot.purchasePrice, lot.currency)}</p></div>
                                  <div><p class="text-slate-500">{translateText('Funding', getAppLanguage())}</p><p class="mt-0.5 text-slate-200">{translateText(lot.fundingType, getAppLanguage())}</p></div>
                                  <div class="col-span-2 sm:col-span-2"><p class="text-slate-500">{translateText('Cash / margin shares', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(lot.cashQuantity)} / {formatClosedTradeQuantity(lot.marginQuantity)}</p></div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p class="mt-2 text-[10px] text-slate-500">{translateText('No FIFO purchase lots are available in the loaded history.', getAppLanguage())}</p>
                          )}
                          {typeof execution.unmatchedQuantity === 'number' && Number.isFinite(execution.unmatchedQuantity) && execution.unmatchedQuantity > 0 && (
                            <p class="mt-2 text-[10px] text-amber-300" role="status">
                              {translateText('Unmatched shares', getAppLanguage())}: {formatClosedTradeQuantity(execution.unmatchedQuantity)}
                            </p>
                          )}
                        </div>
                      </section>
                    ))}
                  </div>
                </details>
              )}
              <details class="mt-3 border-t border-slate-800 pt-2">
                <summary class="cursor-pointer list-none text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
                  {translateText('Funding and guest allocation', getAppLanguage())}
                </summary>
                <div class="mt-2">
                  <ClosedTradeAllocationControls
                    row={row}
                    rowIndex={rowIndex}
                    guestUsers={guestUsers}
                    guestNameById={guestNameById}
                    savedAllocation={state.closedTradeAllocations?.[allocationKey]}
                    compact
                  />
                </div>
              </details>
            </article>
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
                ...visibleTrades.map((row, rowIndex) => {
                  const trade = row.trade;
                  const closedDate = getClosedTradeDate(trade);
                  const durationDays = getClosedTradeDurationDays(trade);
                  const profit = typeof row.profit === 'number' && Number.isFinite(row.profit) ? row.profit : null;
                  const profitText = profit === null ? '—' : (row.profitIsUpperBound === true ? '≤ ' : '') + (profit >= 0 ? '+' : '−') + formatUSD(Math.abs(profit));
                  const profitTone = profit === null || row.profitIsUpperBound === true ? 'text-amber-300' : profit >= 0 ? 'text-emerald-400' : 'text-rose-400';
                  const grossProfit = typeof row.grossProfit === 'number' && Number.isFinite(row.grossProfit) ? row.grossProfit : null;
                  const allocationKey = String(row.allocationKey || ((row.source || 'trade') + ':' + String(trade.id || rowIndex)));
                  const saleExecutions = row.saleExecutions ?? [];
                  const netTone = profit === null || row.profitIsUpperBound === true ? profitTone : profit >= 0 ? 'text-emerald-400' : 'text-rose-400';
                  const detailRow = saleExecutions.length > 0
                    ? h('tr', null, h('td', { colSpan: 9, className: 'bg-slate-950/70 px-3 py-2' }, h(ClosedTradeComparisonDetails, { saleExecutions })))
                    : null;
                  return h('tbody', { key: allocationKey, className: 'divide-y divide-slate-800/80' }, [
                    h('tr', { className: 'align-top transition-colors hover:bg-slate-900/50' }, [
                      h('td', { className: 'min-w-[9rem] px-3 py-2.5 font-semibold text-slate-100' }, String(trade.ticker || '—').replace('.US', '')),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-slate-400' }, formatClosedTradeDate(closedDate)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-200' }, trade.shares ?? '—'),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right text-slate-300' }, formatClosedTradeDuration(durationDays)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-200' }, formatClosedTradePrice(row.entryPrice, row.priceCurrency)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-200' }, formatClosedTradePrice(row.exitPrice, row.priceCurrency)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums ' + (grossProfit === null ? 'text-slate-500' : grossProfit >= 0 ? 'text-emerald-300' : 'text-rose-300') }, grossProfit === null ? '—' : (grossProfit >= 0 ? '+' : '−') + formatUSD(Math.abs(grossProfit))),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-300' }, [
                        h('div', null, translateText('Fees', getAppLanguage()) + ': ' + (row.fees == null ? '—' : formatUSD(Number(row.fees)))),
                        h('div', null, translateText('Commissions', getAppLanguage()) + ': ' + (row.commissionsKnown === false ? '—' : row.commissionsComplete === false ? '≥' : '') + (row.commissionsKnown === false ? '' : formatUSD(Number(row.commissions ?? 0))))
                      ]),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums ' + netTone }, profitText)
                    ]),
                    detailRow
                  ]);
                })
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
