import { formatUSD } from '../../../utils/formatters';
import { getAppLanguage, translateText } from '../../../services/i18n';
import { InfoTooltip } from '../../../components/InfoTooltip';

interface CashCushionHoldingsSummaryProps {
  holdings: ReadonlyArray<{ ticker?: string }>;
  pricedHoldingCount: number;
  unpricedHoldingCount: number;
  stocksTotal: number;
  balanceSync: { hasSnapshot: boolean; status: string };
  fundingSummary: { cashPercent: number; marginPercent: number } | null;
  showActiveTranches: boolean;
  brokerExecutionHistory: { status: string };
  executedTradesCount: number;
  activeTrancheCount: number;
}

/** Compact, read-only summary of the current cash-holdings snapshot and funding mix. */
export function CashCushionHoldingsSummary({
  holdings,
  pricedHoldingCount,
  unpricedHoldingCount,
  stocksTotal,
  balanceSync,
  fundingSummary,
  showActiveTranches,
  brokerExecutionHistory,
  executedTradesCount,
  activeTrancheCount
}: CashCushionHoldingsSummaryProps) {
  const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';

  return (
    <section
      aria-label={translateText('Holdings summary', getAppLanguage())}
      class="cash-holdings-summary grid grid-cols-2 items-stretch gap-2 md:grid-cols-3"
    >
      <article class="flex min-w-0 flex-col gap-0.5 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
        <div class="flex min-w-0 items-center gap-1">
          <p class="text-[9px] font-semibold uppercase tracking-wide text-slate-400">
            {translateText('Cash holdings market value', getAppLanguage())}
          </p>
          {holdings.length > 0 && pricedHoldingCount > 0 && unpricedHoldingCount === 0 && balanceSync.hasSnapshot && (
            <InfoTooltip label={translateText('Cash holdings market value', getAppLanguage())}>
              {translateText('Based on priced cash holdings.', getAppLanguage())}
            </InfoTooltip>
          )}
        </div>
        <p class="whitespace-nowrap text-base font-black leading-tight tabular-nums text-white sm:text-lg" data-testid="cash-holdings-market-value">
          {holdings.length > 0 && pricedHoldingCount > 0
            ? (unpricedHoldingCount > 0 ? '≥' : '') + formatUSD(stocksTotal)
            : '—'}
        </p>
        {balanceSync.hasSnapshot && holdings.length > 0 && (
          <div class="flex flex-wrap gap-x-2 text-[9px] leading-4 tabular-nums" data-testid="cash-holdings-quality">
            <span class="text-emerald-300">
              {pricedHoldingCount} {translateText('Priced', getAppLanguage())}
            </span>
            {unpricedHoldingCount > 0 && (
              <span class="text-amber-300">
                {unpricedHoldingCount} {translateText('Unpriced', getAppLanguage())}
              </span>
            )}
          </div>
        )}
        <p class="text-[9px] leading-4 text-slate-500">
          {holdings.length === 0
            ? translateText('No cash holdings are currently tracked.', getAppLanguage())
            : unpricedHoldingCount > 0
              ? translateText('Priced holdings only; some quotes are unavailable.', getAppLanguage())
              : !balanceSync.hasSnapshot
                ? translateText('Holdings data is unavailable.', getAppLanguage())
                : ''}
        </p>
      </article>

      <article class="flex min-w-0 flex-col gap-0.5 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
        <p class="text-[9px] font-semibold uppercase tracking-wide text-slate-400">
          {translateText('Cash holdings', getAppLanguage())}
        </p>
        <p class="text-base font-black leading-tight tabular-nums text-white sm:text-lg">
          {balanceSync.hasSnapshot ? holdings.length.toLocaleString(locale) : '—'}
        </p>
        <p class="text-[9px] leading-4 text-slate-500">
          {balanceSync.status === 'stale'
            ? translateText('Last saved broker holdings; latest refresh failed.', getAppLanguage())
            : balanceSync.hasSnapshot
              ? translateText('Tracked holding records', getAppLanguage())
              : translateText('Holdings data is unavailable.', getAppLanguage())}
        </p>
      </article>

      {showActiveTranches && (
        <article class="flex min-w-0 flex-col gap-0.5 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
          <p class="text-[9px] font-semibold uppercase tracking-wide text-slate-400">
            {translateText('Open purchase lots', getAppLanguage())}
          </p>
          <p class="text-base font-black leading-tight tabular-nums text-white sm:text-lg">
            {brokerExecutionHistory.status === 'loading' || (brokerExecutionHistory.status === 'error' && executedTradesCount === 0)
              ? '—'
              : activeTrancheCount.toLocaleString(locale)}
          </p>
          <p class="text-[9px] leading-4 text-slate-500">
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

      {fundingSummary && (
        <article class="col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 md:col-span-3">
          <p class="shrink-0 text-[9px] font-semibold uppercase tracking-wide text-slate-400">
            {translateText('Funding', getAppLanguage())}
          </p>
          <svg
            viewBox="0 0 100 8"
            preserveAspectRatio="none"
            class="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-slate-800"
            role="img"
            aria-label={
              translateText('Funding', getAppLanguage()) + ': ' +
              translateText('Cash', getAppLanguage()) + ' ' + fundingSummary.cashPercent.toFixed(1) + '%, ' +
              translateText('Margin', getAppLanguage()) + ' ' + fundingSummary.marginPercent.toFixed(1) + '%'
            }
          >
            <rect x="0" y="0" width={fundingSummary.cashPercent} height="8" class="fill-cyan-400" />
            <rect x={fundingSummary.cashPercent} y="0" width={fundingSummary.marginPercent} height="8" class="fill-amber-400" />
          </svg>
          <p class="font-mono text-[10px] tabular-nums text-slate-300">
            {translateText('Cash', getAppLanguage())} {fundingSummary.cashPercent.toFixed(1)}%
            <span class="px-1 text-slate-600" aria-hidden="true">/</span>
            {translateText('Margin', getAppLanguage())} {fundingSummary.marginPercent.toFixed(1)}%
          </p>
        </article>
      )}
    </section>
  );
}
