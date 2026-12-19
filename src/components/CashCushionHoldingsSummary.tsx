import { formatUSD } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import { InfoTooltip } from './InfoTooltip';
interface CashCushionHoldingsSummaryProps {
  holdings: ReadonlyArray<{ ticker?: string }>;
  pricedHoldingCount: number; unpricedHoldingCount: number; stocksTotal: number;
  balanceSync: { hasSnapshot: boolean; status: string };
  fundingSummary: { cashPercent: number; marginPercent: number } | null;
  showActiveTranches: boolean; brokerExecutionHistory: { status: string };
  executedTradesCount: number; activeTrancheCount: number;
}
/** Read-only summary of the current cash-holdings snapshot and funding mix. */
export function CashCushionHoldingsSummary({
  holdings, pricedHoldingCount, unpricedHoldingCount, stocksTotal, balanceSync,
  fundingSummary, showActiveTranches, brokerExecutionHistory, executedTradesCount, activeTrancheCount
}: CashCushionHoldingsSummaryProps) {
  return (
        <section aria-label={translateText('Holdings summary', getAppLanguage())} class="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
          <article class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5">
            <div class="flex items-center gap-1">
              <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{translateText('Cash holdings market value', getAppLanguage())}</p>
              {holdings.length > 0 && pricedHoldingCount > 0 && unpricedHoldingCount === 0 && balanceSync.hasSnapshot && (
                <InfoTooltip label={translateText('Cash holdings market value', getAppLanguage())}>{translateText('Based on priced cash holdings.', getAppLanguage())}</InfoTooltip>
              )}
            </div>
            <p class="mt-1 break-words text-xl font-black tabular-nums text-white" data-testid="cash-holdings-market-value">
              {holdings.length > 0 && pricedHoldingCount > 0
                ? (unpricedHoldingCount > 0 ? '≥' : '') + formatUSD(stocksTotal)
                : '—'}
            </p>
            {balanceSync.hasSnapshot && holdings.length > 0 && (
              <div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[10px] tabular-nums" data-testid="cash-holdings-quality">
                <span class="text-emerald-300">{pricedHoldingCount} {translateText('Priced', getAppLanguage())}</span>
                {unpricedHoldingCount > 0 && (
                  <span class="text-amber-300">{unpricedHoldingCount} {translateText('Unpriced', getAppLanguage())}</span>
                )}
              </div>
            )}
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
            <p class="mt-1 break-words text-xl font-black tabular-nums text-white">{balanceSync.hasSnapshot ? holdings.length.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US') : '—'}</p>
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
                {brokerExecutionHistory.status === 'loading' || (brokerExecutionHistory.status === 'error' && executedTradesCount === 0)
                  ? '—'
                  : activeTrancheCount.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')}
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
  );
}
