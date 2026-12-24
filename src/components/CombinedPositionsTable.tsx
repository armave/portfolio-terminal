import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { useState } from 'preact/hooks';
import { formatQuoteMetadata, formatUSD } from '../utils/formatters';
import { getMarginPositionMarketSummaries, type MarginPositionMarketSummary } from '../domain/portfolioSelectors';
import { getAppLanguage, translateText } from '../services/i18n';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import { TableScrollRegion } from './TableScrollRegion';
import { QuoteVolumeBadge } from './QuoteVolumeBadge';
import type { BoardState } from '../types/portfolio';

type SortKey = 'ticker' | 'marketValue' | 'unrealizedPnl' | 'unrealizedPnlPct' | 'weight';
type SortDirection = 'asc' | 'desc';

interface CombinedPositionsTableProps {
  positions: BoardState['positions'];
  refreshIntervalMs: number;
  isAdmin: boolean;
}

const money = (value: number | null) => value === null ? '—' : formatUSD(value);
const signedMoney = (value: number | null) => value === null ? '—' : (value >= 0 ? '+' : '') + formatUSD(value);
const signedPercent = (value: number | null) => value === null || !Number.isFinite(value)
  ? '—'
  : (value >= 0 ? '+' : '') + value.toFixed(2) + '%';
const pnlClass = (value: number | null) => value === null ? 'is-muted' : value >= 0 ? 'is-positive' : 'is-negative';

export function CombinedPositionsTable({ positions, refreshIntervalMs, isAdmin }: CombinedPositionsTableProps) {
  const applicationRuntime = useApplicationRuntime();
  const language = getAppLanguage();
  const rows = getMarginPositionMarketSummaries(positions);
  const [sortKey, setSortKey] = useState<SortKey>('marketValue');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const sharesText = (shares: number) => shares.toLocaleString(language === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 });
  const completeMarketValue = rows.length > 0 && rows.every(row => row.marketValue !== null)
    ? rows.reduce((total, row) => total + (row.marketValue ?? 0), 0)
    : null;
  const getWeight = (row: MarginPositionMarketSummary): number | null =>
    completeMarketValue !== null && completeMarketValue > 0 && row.marketValue !== null
      ? row.marketValue / completeMarketValue
      : null;
  const getSortValue = (row: MarginPositionMarketSummary): string | number | null => {
    switch (sortKey) {
      case 'ticker': return row.ticker;
      case 'marketValue': return row.marketValue;
      case 'unrealizedPnl': return row.unrealizedPnl;
      case 'unrealizedPnlPct': return row.unrealizedPnlPct;
      case 'weight': return getWeight(row);
    }
  };
  const sortedRows = [...rows].sort((left, right) => {
    const a = getSortValue(left);
    const b = getSortValue(right);
    if (a === null && b === null) return left.ticker.localeCompare(right.ticker);
    if (a === null) return 1;
    if (b === null) return -1;
    const comparison = typeof a === 'string' && typeof b === 'string' ? a.localeCompare(b) : Number(a) - Number(b);
    return comparison * (sortDirection === 'asc' ? 1 : -1);
  });
  const sortBy = (key: SortKey) => {
    if (key === sortKey) setSortDirection(current => current === 'asc' ? 'desc' : 'asc');
    else {
      setSortKey(key);
      setSortDirection(key === 'ticker' ? 'asc' : 'desc');
    }
  };
  const sortButton = (key: SortKey, label: string) => (
    <button type="button" class="combined-position-sort-button" onClick={() => sortBy(key)} aria-label={label}>
      {label}<span aria-hidden="true">{sortKey === key ? (sortDirection === 'asc' ? ' ↑' : ' ↓') : ' ↕'}</span>
    </button>
  );
  const mobileSortLabel = translateText('Sort by', language);
  const changeMobileSort = (key: SortKey) => {
    setSortKey(key);
    setSortDirection(key === 'ticker' ? 'asc' : 'desc');
  };
  const toggleSortDirection = () => setSortDirection(current => current === 'asc' ? 'desc' : 'asc');
  const openPosition = (ticker: string) => { void applicationRuntime.navigation.navigate(ticker); };
  const quoteStatus = (row: MarginPositionMarketSummary) => {
    const position = positions?.[row.ticker];
    return row.marketPrice === null ? translateText('Quote unavailable', language)
      : position ? formatQuoteMetadata(position, refreshIntervalMs) : translateText('Not available', language);
  };
  const badge = (row: MarginPositionMarketSummary) => {
    const position = positions?.[row.ticker];
    return position ? (
      <QuoteVolumeBadge
        volumeValue={position.quoteDetails?.volumeValue}
        currency={position.quoteDetails?.currency}
        lastTradeTime={position.quoteDetails?.lastTradeTime}
        serverTime={position.quoteDetails?.serverTime}
        isAdmin={isAdmin}
      />
    ) : null;
  };
  const dailyPnl = (row: MarginPositionMarketSummary): number | null => {
    const details = positions?.[row.ticker]?.quoteDetails;
    if (
      !details ||
      details.currency?.trim().toUpperCase() !== 'USD' ||
      typeof details.change !== 'number' ||
      !Number.isFinite(details.change)
    ) return null;
    const value = row.shares * details.change;
    return Number.isFinite(value) ? value : null;
  };
  const weightText = (row: MarginPositionMarketSummary) => {
    const weight = getWeight(row);
    return weight === null ? '—' : (weight * 100).toFixed(1) + '%';
  };

  return (
    <section class="combined-positions" aria-labelledby="combinedPositionsTitle">
      <header class="combined-positions__header">
        <div class="min-w-0">
          <h2 id="combinedPositionsTitle">{translateText('Portfolio positions', language)}</h2>
          <p>{translateText('Compare current market value, gross unrealized P&L and target prices. Select a ticker to open its Margin page.', language)}</p>
        </div>
        {rows.length > 0 && <span class="combined-positions__count">{rows.length} {translateText('positions', language)}</span>}
      </header>
      {rows.length === 0 ? (
        <p class="combined-positions__empty">{translateText('No active Margin positions to compare.', language)}</p>
      ) : (
        <>
          <TableScrollRegion label={translateText('Portfolio positions comparison table', language)} className="combined-positions-table-region hidden sm:block">
            <table class="combined-positions-table">
              <caption class="sr-only">{translateText('Portfolio positions comparison table', language)}</caption>
              <thead class="sticky top-0 z-10 bg-slate-950/95 backdrop-blur-sm">
                <tr>
                  <th scope="col" class="sticky left-0 z-10 bg-slate-950/95" aria-sort={sortKey === 'ticker' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    {sortButton('ticker', translateText('Ticker', language))}
                  </th>
                  <th scope="col">{translateText('Shares', language)}</th>
                  <th scope="col">{translateText('Average entry', language)}</th>
                  <th scope="col">{translateText('Last price', language)}</th>
                  <th scope="col" aria-sort={sortKey === 'marketValue' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    {sortButton('marketValue', translateText('Market value', language))}
                  </th>
                  <th scope="col" aria-sort={sortKey === 'unrealizedPnl' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    {sortButton('unrealizedPnl', translateText('Gross unrealized P&L', language))}
                  </th>
                  <th scope="col" aria-sort={sortKey === 'unrealizedPnlPct' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    {sortButton('unrealizedPnlPct', translateText('Return', language))}
                  </th>
                  <th scope="col" aria-sort={sortKey === 'weight' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    {sortButton('weight', translateText('Margin weight', language))}
                  </th>
                  <th scope="col">{translateText('Target price', language)}</th>
                </tr>
              </thead>
              <tbody>
                {sortedRows.map(row => (
                  <tr key={row.ticker}>
                    <th scope="row" class="sticky left-0 z-10 bg-slate-950/95">
                      <button type="button" class="combined-position-ticker" onClick={() => openPosition(row.ticker)}
                        aria-label={translateText('Open Margin position {ticker}', language).replace('{ticker}', row.ticker)}>
                        {row.ticker}
                      </button>
                      <span class="combined-position-quote-status">{quoteStatus(row)}</span>
                      {badge(row)}
                    </th>
                    <td class="tabular-nums">{sharesText(row.shares)}</td>
                    <td class="tabular-nums">{money(row.averageEntryPrice)}</td>
                    <td class="tabular-nums">{money(row.marketPrice)}</td>
                    <td class="tabular-nums">{money(row.marketValue)}</td>
                    <td class={'tabular-nums combined-position-pnl ' + pnlClass(row.unrealizedPnl)}>{signedMoney(row.unrealizedPnl)}</td>
                    <td class={'tabular-nums combined-position-pnl ' + pnlClass(row.unrealizedPnlPct)}>{signedPercent(row.unrealizedPnlPct)}</td>
                    <td class="tabular-nums">{weightText(row)}</td>
                    <td class="tabular-nums">{money(row.targetPrice)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollRegion>
          <div class="sm:hidden flex min-w-0 flex-wrap items-end gap-2 rounded-lg border border-slate-800 bg-slate-950/50 p-2.5" data-testid="combined-positions-mobile-sort">
            <label class="min-w-0 flex-1 space-y-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              <span>{mobileSortLabel}</span>
              <select
                value={sortKey}
                aria-label={mobileSortLabel}
                onChange={(event) => changeMobileSort(event.currentTarget.value as SortKey)}
                class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-3 text-xs font-normal normal-case tracking-normal text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                {...nonAuthFieldProps}
              >
                <option value="ticker">{translateText('Ticker', language)}</option>
                <option value="marketValue">{translateText('Market value', language)}</option>
                <option value="unrealizedPnl">{translateText('Gross unrealized P&L', language)}</option>
                <option value="unrealizedPnlPct">{translateText('Return', language)}</option>
                <option value="weight">{translateText('Margin weight', language)}</option>
              </select>
            </label>
            <button type="button" onClick={toggleSortDirection}
              aria-label={translateText(sortDirection === 'asc' ? 'Sort descending' : 'Sort ascending', language)}
              class="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded border border-slate-700 px-3 text-xs font-semibold text-slate-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
              <span aria-hidden="true">{sortDirection === 'asc' ? '↑' : '↓'}</span>
              {translateText(sortDirection === 'asc' ? 'Ascending' : 'Descending', language)}
            </button>
          </div>
          <ul class="sm:hidden space-y-2" aria-label={translateText('Portfolio positions', language)}>
            {sortedRows.map(row => {
              const dailyPnlValue = dailyPnl(row);
              return (
                <li class="rounded-lg border border-slate-800 bg-slate-950/60 p-3" key={row.ticker}>
                  <header class="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      class="inline-flex min-h-11 min-w-11 items-center rounded-md border border-cyan-900/60 px-3 py-2 text-sm font-bold text-cyan-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
                      onClick={() => openPosition(row.ticker)}
                      aria-label={translateText('Open Margin position {ticker}', language).replace('{ticker}', row.ticker)}
                    >
                      {row.ticker}
                    </button>
                    <div class="min-w-0 text-right">
                      <div class="text-[10px] text-slate-500">{translateText('Market value', language)}</div>
                      <div class="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-100">{money(row.marketValue)}</div>
                    </div>
                  </header>
                  <dl class="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-slate-800 pt-2 text-xs">
                    <div>
                      <dt class="text-slate-500">{translateText('Shares', language)}</dt>
                      <dd class="mt-0.5 text-right font-mono tabular-nums text-slate-200">{sharesText(row.shares)}</dd>
                    </div>
                    <div>
                      <dt class="text-slate-500">{translateText('Day:', language)} P&L</dt>
                      <dd class={'mt-0.5 text-right font-mono tabular-nums ' + pnlClass(dailyPnlValue)}>{signedMoney(dailyPnlValue)}</dd>
                    </div>
                    <div class="col-span-2">
                      <dt class="text-slate-500">{translateText('Gross unrealized P&L', language)}</dt>
                      <dd class={'mt-0.5 text-right font-mono tabular-nums ' + pnlClass(row.unrealizedPnl)}>{signedMoney(row.unrealizedPnl)}</dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
