import { getAppLanguage, translateText } from '../services/i18n';
import type { MarketInsightsFundamentalsViewModel } from './marketInsightsPresentation';

interface MarketInsightsFundamentalsSectionProps {
  viewModel: MarketInsightsFundamentalsViewModel;
}

/** Fundamentals tab; the parent prepares identical provider-derived display values. */
export function MarketInsightsFundamentalsSection({ viewModel }: MarketInsightsFundamentalsSectionProps) {
  return (
        <div class="space-y-2">
      <p class="text-[10px] text-slate-500">{translateText('Provider-sourced fundamentals', getAppLanguage())}</p>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('Trailing P/E', getAppLanguage())}</span>
            <span class="text-white font-bold">
              {viewModel.trailingPe}
            </span>
          </div>
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('Forward P/E', getAppLanguage())}</span>
            <span class="text-white font-bold">
              {viewModel.forwardPe}
            </span>
          </div>
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('PEG Ratio', getAppLanguage())}</span>
            <span class="text-white font-bold">{viewModel.pegRatio}</span>
          </div>
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('Short % Float', getAppLanguage())}</span>
            <span class="text-amber-400 font-bold">{viewModel.shortPercentOfFloat}</span>
          </div>
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('Profit Margin', getAppLanguage())}</span>
            <span class="text-white font-bold">{viewModel.profitMargin}</span>
          </div>
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('ROE', getAppLanguage())}</span>
            <span class="text-white font-bold">{viewModel.returnOnEquity}</span>
          </div>
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('Price to Book', getAppLanguage())}</span>
            <span class="text-white font-bold">{viewModel.priceToBook}</span>
          </div>
          <div class="bg-slate-900/70 p-2 rounded border border-slate-800/80">
            <span class="text-[10px] text-slate-500 uppercase block">{translateText('Total Debt', getAppLanguage())}</span>
            <span class="text-rose-400 font-bold">
              {viewModel.totalDebt}
            </span>
          </div>
        </div>
      </div>
    );
}
