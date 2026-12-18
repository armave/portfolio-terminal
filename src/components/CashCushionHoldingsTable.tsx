import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { formatUSD, formatQuoteMetadata } from '../utils/formatters';
import { sentimentLabel, type SentimentDirection } from '../features/quotes/sentiment';
import type { ActiveBrokerTranche, ActiveTrancheMix, ActiveTrancheType, CashStockHolding } from '../types/portfolio';
import type { GuestCashHolding } from '../domain/guestPortfolio';
import { getAssignableActiveTrancheCashQuantity } from '../domain/activeTrancheGuestAssignment';
import { normalizeActiveTrancheMix, getActiveTrancheType } from '../domain/freedomPortfolio';
import { getCashHoldingDisplayMetrics, type CashHoldingSortKey, type CashHoldingDisplayRow } from '../features/cash/cashCushionModel';
import { getAppLanguage, translateText } from '../services/i18n';
import { QuoteVolumeBadge } from './QuoteVolumeBadge';
import { InfoTooltip } from './InfoTooltip';
import { SearchClearButton } from './SearchClearButton';
import { TableScrollRegion } from './TableScrollRegion';
import { TablePagination } from './TablePagination';
import { renderDailyQuoteSubtext, type GuestAnalystTarget } from './cashCushionPresentation';
const BADGE_STYLES: Record<string,string> = {
 bullish:'border-emerald-800 bg-emerald-950/50 text-emerald-300',
 bearish:'border-rose-800 bg-rose-950/50 text-rose-300',
 neutral:'border-slate-700 bg-slate-900 text-slate-300',
 unknown:'border-slate-800 bg-slate-950 text-slate-500'
};
type CashHoldingLike = CashStockHolding | GuestCashHolding;
type VisibleCashHoldingTableRow = {type:'group';key:string;label:string}|{type:'holding';key:string;holding:CashHoldingLike};
interface CashHoldingPaginationState {currentPage:number;pageCount:number;pageSize:number;start:number;end:number;setPage:(page:number)=>void;setPageSize:(size:number)=>void;}
export interface CashCushionHoldingsTableProps {
 isAdmin:boolean; guestUserId?:string; holdings:CashHoldingLike[];
 displayHoldingRows:CashHoldingDisplayRow<CashHoldingLike>[]; filteredDisplayHoldingRows:CashHoldingDisplayRow<CashHoldingLike>[];
 visibleDisplayTableRows:VisibleCashHoldingTableRow[]; cashHoldingsPagination:CashHoldingPaginationState;
 holdingSearchInputRef:{current:HTMLInputElement|null}; holdingSearchQuery:string;
 holdingSortKey:CashHoldingSortKey;holdingSortDirection:'asc'|'desc';unpricedOnly:boolean;hasActiveHoldingFilters:boolean;
 stocksTotal:number;pricedHoldingCount:number;unpricedHoldingCount:number;activeTranches:ActiveBrokerTranche[];
 activeTrancheGuestAssignments:Record<string,string>;activeTrancheTypes:Record<string,ActiveTrancheType>;
 activeTrancheMixes:Record<string,ActiveTrancheMix>;defaultActiveTrancheType?:ActiveTrancheType;
 guestAnalystTargets:Record<string,GuestAnalystTarget>;refreshIntervalMs:number;marketDepthAvailable:boolean;
 onSearchQueryChange:(value:string)=>void;onSortKeyChange:(value:CashHoldingSortKey)=>void;
 onToggleSortDirection:()=>void;onToggleUnpricedOnly:()=>void;onResetFilters:()=>void;onMarketDepthRequest:(ticker:string)=>void;
}
/** Responsive cash-holdings workbench; only presents the selected rows. */
export function CashCushionHoldingsTable({
 isAdmin,guestUserId,holdings,displayHoldingRows,filteredDisplayHoldingRows,visibleDisplayTableRows,
 cashHoldingsPagination,holdingSearchInputRef,holdingSearchQuery,holdingSortKey,holdingSortDirection,
 unpricedOnly,hasActiveHoldingFilters,stocksTotal,pricedHoldingCount,unpricedHoldingCount,activeTranches,
 activeTrancheGuestAssignments,activeTrancheTypes,activeTrancheMixes,defaultActiveTrancheType,guestAnalystTargets,
 refreshIntervalMs,marketDepthAvailable,onSearchQueryChange,onSortKeyChange,onToggleSortDirection,
 onToggleUnpricedOnly,onResetFilters,onMarketDepthRequest
}:CashCushionHoldingsTableProps) {
 return (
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
                          onSearchQueryChange((event.currentTarget as HTMLInputElement).value);
                          cashHoldingsPagination.setPage(1);
                        }}
                        class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-3 pr-9 text-xs font-normal normal-case tracking-normal text-slate-100 placeholder:text-slate-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                       {...nonAuthTextFieldProps}/>
                      <SearchClearButton
                        value={holdingSearchQuery}
                        inputRef={holdingSearchInputRef}
                        onClear={() => {
                          onSearchQueryChange('');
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
                        onSortKeyChange((event.currentTarget as HTMLSelectElement).value as CashHoldingSortKey);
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
                      onToggleSortDirection();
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
                      onToggleUnpricedOnly();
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
                      onClick={onResetFilters}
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
                    const type = getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, defaultActiveTrancheType);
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
                                onClick={() => onMarketDepthRequest(h.ticker)}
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
 );
}
