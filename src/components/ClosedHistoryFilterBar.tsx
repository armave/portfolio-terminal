import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { getAppLanguage, translateText } from '../services/i18n';
import { SearchClearButton } from './SearchClearButton';
import type { ClosedHistoryDateRange, ClosedHistoryFundingFilter, ClosedHistoryPerformanceFilter, ClosedHistorySortOrder } from '../features/trades/closedHistoryRows';

export interface ClosedHistoryActiveFilter {
  key: string;
  label: string;
  remove: () => void;
}
interface ClosedHistoryFilterBarProps {
  tradeSearchInputRef: { current: HTMLInputElement | null };
  tradeSearchQuery: string;
  setTradeSearchQuery: (value: string) => void;
  pagination: { setPage: (page: number) => void };
  dateRange: ClosedHistoryDateRange;
  setDateRange: (value: ClosedHistoryDateRange) => void;
  performanceFilter: ClosedHistoryPerformanceFilter;
  setPerformanceFilter: (value: ClosedHistoryPerformanceFilter) => void;
  fundingFilter: ClosedHistoryFundingFilter;
  setFundingFilter: (value: ClosedHistoryFundingFilter) => void;
  sortOrder: ClosedHistorySortOrder;
  setSortOrder: (value: ClosedHistorySortOrder) => void;
  filtersExpanded: boolean;
  setFiltersExpanded: (value: boolean) => void;
  activeNonDefaultTradeFilterCount: number;
  filteredTradeCount: number;
  totalTradeCount: number;
  hasActiveTradeFilters: boolean;
  clearTradeFilters: () => void;
  activeTradeFilters: ReadonlyArray<ClosedHistoryActiveFilter>;
}
export function ClosedHistoryFilterBar({
  tradeSearchInputRef, tradeSearchQuery, setTradeSearchQuery, pagination,
  dateRange, setDateRange, performanceFilter, setPerformanceFilter,
  fundingFilter, setFundingFilter, sortOrder, setSortOrder,
  filtersExpanded, setFiltersExpanded, activeNonDefaultTradeFilterCount,
  filteredTradeCount, totalTradeCount, hasActiveTradeFilters, clearTradeFilters,
  activeTradeFilters
}: ClosedHistoryFilterBarProps) {
  return (
    <section class="rounded-lg border border-slate-800 bg-slate-950/30 px-2.5 py-2 sm:px-3 sm:py-3" aria-label={translateText('Trade history filters', getAppLanguage())}>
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
                class={filtersExpanded ? 'col-span-2 grid grid-cols-2 gap-2 sm:col-span-4 sm:grid-cols-4' : 'col-span-2 hidden grid-cols-2 gap-2 sm:col-span-4 sm:grid sm:grid-cols-4'}>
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
                <span class="font-mono tabular-nums text-slate-300">{filteredTradeCount} / {totalTradeCount} {translateText('records', getAppLanguage())}</span>
                {hasActiveTradeFilters && <button type="button" onClick={clearTradeFilters} class="min-h-11 rounded border border-slate-700 px-3 font-semibold text-slate-300 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">{translateText('Clear all', getAppLanguage())}</button>}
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
              </div>
            )}
          </section>
  );
}
