import { formatUSD } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import { InfoTooltip } from './InfoTooltip';
interface ClosedHistorySummaryCardsProps {
  hasUnknownProfit: boolean;
  realizedNet: number;
  knownProfitCount: number;
  winningTrades: number;
  winRate: number;
  hasIncompleteCommissions: boolean;
  totalFees: number;
  averageHoldingDays: number | null;
}
export function ClosedHistorySummaryCards({
  hasUnknownProfit, realizedNet, knownProfitCount, winningTrades, winRate,
  hasIncompleteCommissions, totalFees, averageHoldingDays
}: ClosedHistorySummaryCardsProps) {
  return (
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
  );
}
