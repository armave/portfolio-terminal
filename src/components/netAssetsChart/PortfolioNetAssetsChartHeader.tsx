import { formatUtcDate } from '../portfolioNetAssetsChartFormatting';
import type { NetAssetsChartViewModel } from './usePortfolioNetAssetsChart';

export interface PortfolioNetAssetsChartHeaderProps {
  viewModel: NetAssetsChartViewModel;
  label: (value: string) => string;
  formatMoney: (value: number, currency: string) => string;
}

export function PortfolioNetAssetsChartHeader({
  viewModel,
  label,
  formatMoney
}: PortfolioNetAssetsChartHeaderProps) {
  const { latest, brokerObservationCount, backfillStatus, currency } = viewModel;
  return (
    <>
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 class="text-sm font-bold text-slate-100">{label('Net assets')}</h4>
          {latest && (
            <div class="mt-1 text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
              {formatMoney(latest.netAssets, currency)}
              <span class="ml-2 text-[10px] font-medium text-slate-500">{label('As of')} {formatUtcDate(latest.timestamp)}</span>
            </div>
          )}
          {latest && (
            <div class="mt-1 text-[10px] text-slate-400" data-testid="net-assets-source">
              {label('Broker report')}
            </div>
          )}
        </div>
        {brokerObservationCount > 0 && (
          <span class="text-[10px] tabular-nums text-slate-500">
            {label('Broker observations')}: {brokerObservationCount}
          </span>
        )}
      </div>
      {backfillStatus.syncing && (
        <p class="mt-2 text-[10px] text-slate-400" role="status" aria-live="polite" data-testid="net-assets-backfill-status">
          {label('Loading older TradeNet broker reports in the background…')}
          {backfillStatus.remainingCount > 0 && (
            <span class="ml-1 tabular-nums">({backfillStatus.remainingCount})</span>
          )}
        </p>
      )}
    </>
  );
}
