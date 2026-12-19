import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { useMemo, useRef, useState } from 'preact/hooks';
import type { ActiveBrokerTranche, GuestTrancheLedgerRecord, GuestTrancheLedgerStatus } from '../types/portfolio';
import { filterGuestTrancheLedger, groupGuestTrancheLedgerOperations, summarizeGuestTrancheLedger } from '../domain/guestPortfolio';
import { formatUSD } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import { TableScrollRegion } from './TableScrollRegion';
import { TablePagination } from './TablePagination';
import { DeskPageHeader } from './DeskPageHeader';
import { SearchClearButton } from './SearchClearButton';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';
import { getHistoryDateRangeForPreset, type HistoryDatePreset } from '../ui/historyDateRange';

interface GuestTrancheHistoryProps {
  records: GuestTrancheLedgerRecord[];
  activeTranches: ActiveBrokerTranche[];
}

function formatAssignmentDate(value: number | null | undefined): string {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) return '—';
  return new Date(Number(value)).toLocaleDateString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    year: 'numeric', month: 'short', day: '2-digit'
  });
}

const STATUS_LABELS: Record<GuestTrancheLedgerStatus, string> = {
  active: 'Active assignment',
  closed: 'Closed assignment',
  unassigned: 'Removed'
};

const DATE_RANGE_PRESETS: { value: HistoryDatePreset; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: 'month', label: 'This month' }
];

type GuestHistoryGroup = ReturnType<typeof groupGuestTrancheLedgerOperations>[number];

function getGuestHistoryRowMetrics(group: GuestHistoryGroup, activeTranches: ActiveBrokerTranche[]) {
  const grouped = group.records;
  const record = grouped[0];
  const isClosedTrade = record.trancheId.startsWith('closed-trade:');
  const assignedQuantity = grouped.reduce((total, item) => total + Math.max(0, Number(item.assignedQuantity) || 0), 0);
  const openQuantity = grouped.reduce((total, item) => total + Math.max(0, Number(item.openQuantity) || 0), 0);
  const hasAllAveragePrices = grouped.every((item) =>
    item.averagePrice !== null && item.averagePrice !== undefined && Number.isFinite(Number(item.averagePrice))
  );
  const averagePrice = hasAllAveragePrices && assignedQuantity > 0
    ? grouped.reduce((total, item) => total + Number(item.averagePrice) * Math.max(0, Number(item.assignedQuantity) || 0), 0) / assignedQuantity
    : null;
  const statuses = new Set(grouped.map((item) => item.status));
  const status = statuses.size === 1 ? record.status : null;
  const statusLabel = status === null ? 'Mixed' : STATUS_LABELS[status];
  const statusClass = status === 'active'
    ? 'text-emerald-300'
    : status === 'closed'
      ? 'text-slate-300'
      : status === 'unassigned'
        ? 'text-amber-300'
        : 'text-slate-400';
  const values = grouped.map((item) => item.status === 'active'
    ? activeTranches.find((tranche) => tranche.id === item.trancheId)?.marketValue ?? null
    : item.value ?? null);
  // Do not combine market value, sale proceeds, or P/L across mixed lifecycle states.
  const hasComparableValues = status !== null && values.every((item) =>
    item !== null && item !== undefined && Number.isFinite(Number(item))
  );
  const value = hasComparableValues
    ? values.reduce<number>((total, item) => total + Number(item), 0)
    : null;
  const hasAllNetProfits = grouped.every((item) =>
    item.netProfit !== null && item.netProfit !== undefined && Number.isFinite(Number(item.netProfit))
  );
  const netProfit = hasAllNetProfits
    ? grouped.reduce((total, item) => total + Number(item.netProfit), 0)
    : null;
  const hasOpenCostBasis = grouped.every((item) => {
    const quantity = Math.max(0, Number(item.openQuantity) || 0);
    return quantity === 0 || (
      item.averagePrice !== null && item.averagePrice !== undefined &&
      Number.isFinite(Number(item.averagePrice)) && Number(item.averagePrice) > 0
    );
  });
  const openCostBasis = hasOpenCostBasis
    ? grouped.reduce((total, item) => total + Math.max(0, Number(item.openQuantity) || 0) * Number(item.averagePrice || 0), 0)
    : null;
  const currentUnrealizedPnl = status === 'active' && openQuantity > 0 && value !== null &&
    openCostBasis !== null && Number.isFinite(openCostBasis) && Number.isFinite(value - openCostBasis)
    ? value - openCostBasis
    : null;
  const currentOrExitPnl = status === 'active'
    ? currentUnrealizedPnl
    : status === 'closed'
      ? netProfit
      : null;

  return {
    grouped, record, isClosedTrade, assignedQuantity, openQuantity, averagePrice,
    status, statusLabel, statusClass, value, netProfit, currentOrExitPnl
  };
}

export function GuestTrancheHistory({ records, activeTranches }: GuestTrancheHistoryProps) {
  const [tickerFilter, setTickerFilter] = useState('');
  const tickerSearchInputRef = useRef<HTMLInputElement>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | GuestTrancheLedgerStatus>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [datePreset, setDatePreset] = useState<HistoryDatePreset | 'custom'>('all');

  const applyDatePreset = (preset: HistoryDatePreset) => {
    const range = getHistoryDateRangeForPreset(preset);
    setFromDate(range.fromDate);
    setToDate(range.toDate);
    setDatePreset(preset);
    pagination.setPage(1);
  };
  const updateCustomDateRange = (nextFromDate: string, nextToDate: string) => {
    setFromDate(nextFromDate);
    setToDate(nextToDate);
    setDatePreset(nextFromDate || nextToDate ? 'custom' : 'all');
    pagination.setPage(1);
  };

  const filteredRecords = useMemo(() => filterGuestTrancheLedger(records, {
    ticker: tickerFilter,
    status: statusFilter,
    operationDateFrom: fromDate ? new Date(fromDate + 'T00:00:00').getTime() : undefined,
    operationDateTo: toDate ? new Date(toDate + 'T23:59:59.999').getTime() : undefined
  }), [records, tickerFilter, statusFilter, fromDate, toDate]);
  const groupedRecords = useMemo(() => groupGuestTrancheLedgerOperations(filteredRecords), [filteredRecords]);
  const pagination = useTablePagination('guest-tranche-history', groupedRecords.length, 10);
  const visibleGroupedRecords = sliceTablePage(groupedRecords, pagination.currentPage, pagination.pageSize);
  const summary = useMemo(
    () => summarizeGuestTrancheLedger(filteredRecords, activeTranches),
    [filteredRecords, activeTranches]
  );
  const activeFilters: Array<{ key: string; label: string; remove: () => void }> = [];
  if (tickerFilter.trim()) {
    activeFilters.push({
      key: 'ticker',
      label: translateText('Ticker', getAppLanguage()) + ': ' + tickerFilter.trim(),
      remove: () => { setTickerFilter(''); pagination.setPage(1); }
    });
  }
  if (statusFilter !== 'all') {
    activeFilters.push({
      key: 'status',
      label: translateText(STATUS_LABELS[statusFilter], getAppLanguage()),
      remove: () => { setStatusFilter('all'); pagination.setPage(1); }
    });
  }
  if (fromDate || toDate) {
    const dateLabel = datePreset === 'custom'
      ? [fromDate || '—', toDate || '—'].join(' – ')
      : translateText(DATE_RANGE_PRESETS.find((preset) => preset.value === datePreset)?.label ?? 'All time', getAppLanguage());
    activeFilters.push({
      key: 'date',
      label: translateText('Date range', getAppLanguage()) + ': ' + dateLabel,
      remove: () => {
        setFromDate('');
        setToDate('');
        setDatePreset('all');
        pagination.setPage(1);
      }
    });
  }
  const clearAllFilters = () => {
    setTickerFilter('');
    setStatusFilter('all');
    setFromDate('');
    setToDate('');
    setDatePreset('all');
    pagination.setPage(1);
  };
  const marketValueLabel = summary.unpricedOpenTranches > 0
    ? summary.pricedOpenTranches > 0 ? '≥ ' + formatUSD(summary.currentMarketValue) : '—'
    : formatUSD(summary.currentMarketValue);
  const renderDateControls = () => (
    <div class="space-y-2">
      <div class="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        {DATE_RANGE_PRESETS.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={datePreset === value}
            class={`min-h-11 rounded border px-2.5 text-[11px] font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ${datePreset === value ? 'border-cyan-700 bg-cyan-950/40 text-cyan-200' : 'border-slate-700 text-slate-300 hover:bg-slate-800'}`}
            onClick={() => applyDatePreset(value)}
          >
            {translateText(label, getAppLanguage())}
          </button>
        ))}
      </div>
      <div class="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        <label class="flex min-w-0 flex-1 flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400 sm:min-w-[8rem]">
          {translateText('Date from', getAppLanguage())}
          <input type="date" value={fromDate} max={toDate || undefined} onChange={(event) => updateCustomDateRange((event.currentTarget as HTMLInputElement).value, toDate)}
            class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2 text-xs font-normal normal-case text-slate-200" {...nonAuthFieldProps} />
        </label>
        <label class="flex min-w-0 flex-1 flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400 sm:min-w-[8rem]">
          {translateText('Date to', getAppLanguage())}
          <input type="date" value={toDate} min={fromDate || undefined} onChange={(event) => updateCustomDateRange(fromDate, (event.currentTarget as HTMLInputElement).value)}
            class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2 text-xs font-normal normal-case text-slate-200" {...nonAuthFieldProps} />
        </label>
      </div>
    </div>
  );

  return (
    <section id="guestTrancheHistory" class="desk-page-content min-w-0 space-y-4"
      aria-labelledby="guestTrancheHistoryHeading">
      <DeskPageHeader
        title={translateText('History', getAppLanguage())}
        description={translateText('Your stocks, purchases, and completed trades in one place.', getAppLanguage())}
        titleId="guestTrancheHistoryHeading"
        trailing={
          <span class="text-xs tabular-nums text-slate-400">
            {filteredRecords.length} {translateText('records', getAppLanguage())} / {records.length} {translateText('records', getAppLanguage())}
          </span>
        }
      />

      <p class="max-w-4xl text-xs leading-relaxed text-slate-400">
        {translateText('Assignment history is not the same as current holdings. Active assignment values and closed sale proceeds are reported separately.', getAppLanguage())}
      </p>

      <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div class="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
          <p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Active assignments', getAppLanguage())}</p>
          <p class="mt-1 font-mono text-lg font-bold text-emerald-300">{summary.activeAssignments}</p>
        </div>
        <div class="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
          <p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Closed assignments', getAppLanguage())}</p>
          <p class="mt-1 font-mono text-lg font-bold text-slate-200">{summary.closedAssignments}</p>
        </div>
        <div class="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
          <p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Open cost basis', getAppLanguage())}</p>
          <p class="mt-1 font-mono text-lg font-bold text-slate-100">{summary.openCostBasis > 0 ? formatUSD(summary.openCostBasis) : '—'}</p>
        </div>
        <div class="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
          <p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Open market value', getAppLanguage())}</p>
          <p class="mt-1 font-mono text-lg font-bold text-cyan-300">{summary.pricedOpenTranches + summary.unpricedOpenTranches > 0 ? marketValueLabel : '—'}</p>
        </div>
      </div>
      <p class="text-[10px] leading-relaxed text-slate-500">
        {translateText('These figures reflect the current filters. Open cost basis and market value include active assignments only; closed proceeds and net profit remain separate.', getAppLanguage())}
      </p>
      <div class="space-y-3">
        <div class="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-end">
          <div class="flex min-w-0 flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400 sm:min-w-[8rem] sm:flex-1">
            <label htmlFor="guestTrancheTickerSearch">{translateText('Ticker', getAppLanguage())}</label>
            <div class="relative">
              <input id="guestTrancheTickerSearch" ref={tickerSearchInputRef} type="search" value={tickerFilter}
                onInput={(event) => {
                  setTickerFilter((event.currentTarget as HTMLInputElement).value);
                  pagination.setPage(1);
                }}
                placeholder={translateText('All tickers', getAppLanguage())}
                class="min-h-11 rounded border border-slate-700 bg-slate-950 px-2 pr-9 text-xs font-normal normal-case text-slate-200 placeholder:text-slate-600"  {...nonAuthTextFieldProps}/>
              <SearchClearButton
                value={tickerFilter}
                inputRef={tickerSearchInputRef}
                onClear={() => {
                  setTickerFilter('');
                  pagination.setPage(1);
                }}
              />
            </div>
          </div>
          <label class="flex min-w-0 flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400 sm:hidden">
            {translateText('Status', getAppLanguage())}
            <select value={statusFilter} onChange={(event) => {
              setStatusFilter((event.currentTarget as HTMLSelectElement).value as typeof statusFilter);
              pagination.setPage(1);
            }}
              class="min-h-11 rounded border border-slate-700 bg-slate-950 px-2 text-center text-xs font-normal normal-case text-slate-200" {...nonAuthFieldProps}>
              <option value="all">{translateText('All statuses', getAppLanguage())}</option>
              <option value="active">{translateText('Active assignments', getAppLanguage())}</option>
              <option value="closed">{translateText('Closed assignments', getAppLanguage())}</option>
              <option value="unassigned">{translateText('Removed', getAppLanguage())}</option>
            </select>
          </label>
          <div class="hidden min-w-0 flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400 sm:flex">
            <span>{translateText('Status', getAppLanguage())}</span>
            <div class="flex flex-wrap gap-1" role="group" aria-label={translateText('Status', getAppLanguage())}>
              {([
                { value: 'all', label: 'All' },
                { value: 'active', label: 'Active' },
                { value: 'closed', label: 'Closed' }
              ] as const).map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={statusFilter === value}
                  onClick={() => {
                    setStatusFilter(value);
                    pagination.setPage(1);
                  }}
                  class={`min-h-11 rounded border px-3 text-[11px] font-semibold normal-case transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ${statusFilter === value ? 'border-cyan-700 bg-cyan-950/40 text-cyan-200' : 'border-slate-700 text-slate-300 hover:bg-slate-800'}`}
                >
                  {translateText(label === 'Closed' && getAppLanguage() === 'ru' ? 'Closed assignments' : label, getAppLanguage())}
                </button>
              ))}
              <button type="button" aria-pressed={statusFilter === 'unassigned'} onClick={() => {
                setStatusFilter('unassigned');
                pagination.setPage(1);
              }}
                class={`min-h-11 rounded border px-3 text-[11px] font-semibold normal-case transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ${statusFilter === 'unassigned' ? 'border-amber-700 bg-amber-950/30 text-amber-200' : 'border-slate-700 text-slate-300 hover:bg-slate-800'}`}>
                {translateText('Removed', getAppLanguage())}
              </button>
            </div>
          </div>
        </div>

        <details class="sm:hidden rounded-lg border border-slate-800 bg-slate-950/40 px-3">
          <summary class="flex min-h-11 list-none cursor-pointer items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wide text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
            {translateText('Date range', getAppLanguage())}
            <span aria-hidden="true" class="text-cyan-300">⌄</span>
          </summary>
          <div class="pb-3 pt-1">{renderDateControls()}</div>
        </details>
        <div class="hidden sm:block space-y-2">
          <span class="block text-[11px] font-semibold uppercase tracking-wide text-slate-400">{translateText('Date range', getAppLanguage())}</span>
          {renderDateControls()}
        </div>
      </div>
      {activeFilters.length > 0 && (
        <div class="history-filter-chip-list" role="group" aria-label={translateText('Active filters', getAppLanguage())}>
          {activeFilters.map((filter) => (
            <button
              key={filter.key}
              type="button"
              class="history-filter-chip cursor-pointer transition hover:border-cyan-500/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300"
              aria-label={translateText('Remove filter', getAppLanguage()) + ': ' + filter.label}
              onClick={filter.remove}
            >
              <span>{filter.label}</span>
              <span class="ml-1 shrink-0" aria-hidden="true">×</span>
            </button>
          ))}
          <button
            type="button"
            onClick={clearAllFilters}
            class="min-h-11 rounded border border-slate-700 px-3 text-[10px] font-semibold text-slate-300 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
          >
            {translateText('Clear all', getAppLanguage())}
          </button>
        </div>
      )}

      {records.length === 0 ? (
        <div class="rounded-lg border border-dashed border-slate-800 px-3 py-5 text-center text-xs text-slate-500">
          <p class="font-semibold text-slate-300">{translateText('No stock history yet.', getAppLanguage())}</p>
          <p class="mt-2 leading-relaxed">{translateText('Your stock purchases and completed trades will appear here after the next portfolio update.', getAppLanguage())}</p>
        </div>
      ) : filteredRecords.length === 0 ? (
        <div class="rounded-lg border border-dashed border-slate-800 px-3 py-5 text-center text-xs text-slate-500">
          <p>{translateText('No stocks match these filters.', getAppLanguage())}</p>
          <button type="button" onClick={clearAllFilters} class="mt-3 min-h-11 rounded border border-slate-700 px-3 font-semibold text-slate-200 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300">
            {translateText('Clear filters', getAppLanguage())}
          </button>
        </div>
      ) : (
        <>

        <div id="guestTrancheHistoryMobileCards" class="sm:hidden space-y-2">
          {visibleGroupedRecords.map((group) => {
            const metrics = getGuestHistoryRowMetrics(group, activeTranches);
            const { record, assignedQuantity, averagePrice, status, statusLabel, statusClass, value, currentOrExitPnl } = metrics;
            return (
              <article key={metrics.grouped.map((item) => item.assignmentId).join('|')} class="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <h3 class="text-base font-black tracking-wide text-cyan-300">{record.ticker}</h3>
                  <span class={`inline-flex min-h-7 items-center rounded-full border px-2.5 text-[10px] font-bold ${statusClass} ${status === 'active' ? 'border-emerald-800/70 bg-emerald-950/30' : status === 'closed' ? 'border-slate-700 bg-slate-900' : status === 'unassigned' ? 'border-amber-800/70 bg-amber-950/30' : 'border-slate-700 bg-slate-900'}`}>
                    {translateText(statusLabel, getAppLanguage())}
                  </span>
                </div>
                <p class="mt-1 text-[10px] text-slate-500">{formatAssignmentDate(group.operationAt)}</p>
                <dl class="mt-3 grid grid-cols-2 gap-x-3 gap-y-3 border-t border-slate-800 pt-3">
                  <div>
                    <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Assigned shares', getAppLanguage())}</dt>
                    <dd class="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-200">{assignedQuantity.toLocaleString(undefined, { maximumFractionDigits: 4 })}</dd>
                  </div>
                  <div>
                    <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Entry price', getAppLanguage())}</dt>
                    <dd class="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-200">{averagePrice !== null ? formatUSD(averagePrice) : '—'}</dd>
                  </div>
                  <div>
                    <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText(status === 'active' ? 'Current market value' : status === 'closed' ? 'Sale proceeds' : 'Value', getAppLanguage())}</dt>
                    <dd class="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-200">{value !== null ? formatUSD(value) : '—'}</dd>
                  </div>
                  <div>
                    <dt class="text-[10px] uppercase tracking-wide text-slate-500">{translateText(status === 'active' ? 'Unrealized P/L' : status === 'closed' ? 'Net P&L' : 'P&L unavailable', getAppLanguage())}</dt>
                    <dd class={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${currentOrExitPnl === null ? 'text-slate-500' : currentOrExitPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                      {currentOrExitPnl !== null ? (currentOrExitPnl > 0 ? '+' : currentOrExitPnl < 0 ? '−' : '') + formatUSD(Math.abs(currentOrExitPnl)) : '—'}
                    </dd>
                  </div>
                </dl>
              </article>
            );
          })}
        </div>
        <div class="hidden sm:block">
        <TableScrollRegion label={translateText('Stock history table', getAppLanguage())} className="table-scroll-wrapper guest-assignment-history-scroll" focusClassName="focus-visible:outline-indigo-400">
          <table class="guest-assignment-history-table w-full border-collapse text-left text-xs">
            <caption class="sr-only">{translateText('Stock history table', getAppLanguage())}</caption>
            <thead>
              <tr class="border-b border-slate-800 text-[11px] uppercase tracking-wide text-slate-400">
                <th scope="col" class="sticky left-0 z-20 bg-slate-950/95 px-2 py-2">{translateText('Ticker', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2">{translateText('Date', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2">{translateText('Source', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2 text-right">{translateText('Shares', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2 text-right">{translateText('Remaining shares', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2 text-right">{translateText('Average cost', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2 text-right">{translateText('Value', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2 text-right">{translateText('Net P&L', getAppLanguage())}</th>
                <th scope="col" class="px-2 py-2 text-right">{translateText('Status', getAppLanguage())}</th>
              </tr>
            </thead>
            <tbody id="guestTrancheHistoryTableBody" class="divide-y divide-slate-800/70 font-mono">
              {visibleGroupedRecords.map((group) => {
                const metrics = getGuestHistoryRowMetrics(group, activeTranches);
                const { grouped, record, isClosedTrade, assignedQuantity, openQuantity, averagePrice,
                  status, statusLabel, statusClass, value, currentOrExitPnl } = metrics;
                return (
                  <tr key={grouped.map((item) => item.assignmentId).join('|')} class="hover:bg-slate-900/60">
                    <td data-label={translateText('Ticker', getAppLanguage())} class="sticky left-0 z-10 bg-slate-950/95 px-2 py-2 font-bold text-cyan-300">{record.ticker}</td>
                    <td data-label={translateText('Date', getAppLanguage())} class="whitespace-nowrap px-2 py-2 text-slate-400">{formatAssignmentDate(group.operationAt)}</td>
                    <td data-label={translateText('Source', getAppLanguage())} class="px-2 py-2 text-slate-400">{isClosedTrade ? translateText('Trade', getAppLanguage()) : translateText('Tranche', getAppLanguage())}</td>
                    <td data-label={translateText('Shares', getAppLanguage())} class="px-2 py-2 text-right tabular-nums text-slate-200">{assignedQuantity.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                    <td data-label={translateText('Remaining shares', getAppLanguage())} class="px-2 py-2 text-right tabular-nums text-slate-200">{openQuantity.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                    <td data-label={translateText('Average cost', getAppLanguage())} class="px-2 py-2 text-right tabular-nums text-slate-300">{averagePrice !== null ? formatUSD(averagePrice) : '—'}</td>
                    <td data-label={translateText(status === 'active' ? 'Current market value' : status === 'closed' ? 'Sale proceeds' : 'Value', getAppLanguage())} class="px-2 py-2 text-right tabular-nums text-slate-300">{value !== null ? formatUSD(value) : '—'}</td>
                    <td data-label={translateText(status === 'active' ? 'Unrealized P/L' : status === 'closed' ? 'Net P&L' : 'P&L unavailable', getAppLanguage())} class={`px-2 py-2 text-right tabular-nums ${currentOrExitPnl === null ? 'text-slate-500' : currentOrExitPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                      {currentOrExitPnl !== null ? formatUSD(currentOrExitPnl) : '—'}
                    </td>
                    <td data-label={translateText('Status', getAppLanguage())} class="px-2 py-2 text-right">
                      <span class={statusClass}>{translateText(statusLabel, getAppLanguage())}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr class="border-t border-slate-700 text-[10px] text-slate-400">
                <td colSpan={9} class="px-2 py-2">
                  {translateText('Cost basis across filtered records:', getAppLanguage())} {summary.totalAssignedCostBasis > 0 ? formatUSD(summary.totalAssignedCostBasis) : '—'}
                  {summary.unassignedAssignments > 0 ? ` · ${summary.unassignedAssignments} ${translateText('Removed', getAppLanguage())}` : ''}
                  {summary.unpricedOpenTranches > 0 ? translateText('· Some open holdings have no current quote', getAppLanguage()) : ''}
                </td>
              </tr>
            </tfoot>
          </table>
        </TableScrollRegion>
        </div>
        <TablePagination
          tableLabel={translateText('Stock history table', getAppLanguage())}
          page={pagination.currentPage}
          pageCount={pagination.pageCount}
          pageSize={pagination.pageSize}
          start={pagination.start}
          end={pagination.end}
          total={groupedRecords.length}
          onPageChange={pagination.setPage}
          onPageSizeChange={pagination.setPageSize}
          controlsId="guestTrancheHistoryTableBody"
        />
        </>
      )}
      <p class="text-[10px] text-slate-400">{translateText("Value shows current market value for open tranches and sale proceeds for closed trades. Net P&L appears only when the closed trade's net result is available.", getAppLanguage())}</p>
    </section>
  );
}
