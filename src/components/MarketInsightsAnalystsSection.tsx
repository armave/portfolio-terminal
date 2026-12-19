import { getAppLanguage, translateText } from '../services/i18n';
import type { MarketInsightsAnalystsViewModel } from './marketInsightsPresentation';

interface MarketInsightsAnalystsSectionProps {
  viewModel: MarketInsightsAnalystsViewModel;
}

/** Analyst targets and recent firm actions using an immutable typed view model. */
export function MarketInsightsAnalystsSection({ viewModel }: MarketInsightsAnalystsSectionProps) {
  return (
    <div>
      <p class="mb-2 text-[10px] text-slate-500">{translateText('Provider analyst estimates · not a prediction', getAppLanguage())}</p>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 border-b border-slate-800/60 pb-3">
        <div>
          <span class="text-slate-500 block text-[10px]">{translateText('Mean', getAppLanguage())}</span>
          <span class="text-emerald-400 font-bold">
            ${viewModel.mean}
          </span>
        </div>
        <div>
          <span class="text-slate-500 block text-[10px]">{translateText('High', getAppLanguage())}</span>
          <span class="text-emerald-400 font-bold">
            ${viewModel.high}
          </span>
        </div>
        <div>
          <span class="text-slate-500 block text-[10px]">{translateText('Low', getAppLanguage())}</span>
          <span class="text-rose-400 font-bold">
            ${viewModel.low}
          </span>
        </div>
        <div>
          <span class="text-slate-500 block text-[10px]">{translateText('Consensus', getAppLanguage())}</span>
          <span class="text-cyan-300 font-bold uppercase">
            {viewModel.consensus}
          </span>
        </div>
      </div>
      <div>
        <span class="text-[10px] text-slate-500 uppercase block mb-2">
          {translateText('Recent Firm Actions', getAppLanguage())}
        </span>
        {viewModel.recentActions.length > 0 ? (
          viewModel.recentActions.map((action, index) => (
            <div
              key={index}
              class="flex justify-between items-center border-b border-slate-800/60 py-1.5 last:border-0"
            >
              <span class="text-slate-300">{action.firm}</span>
              <span
                class={`text-[10px] font-bold ${action.action === 'up'
                  ? 'text-emerald-400'
                  : action.action === 'down'
                    ? 'text-rose-400'
                    : 'text-cyan-400'
                  }`}
              >
                {action.grade}
              </span>
            </div>
          ))
        ) : (
          <div class="text-slate-500">{translateText('No recent actions', getAppLanguage())}</div>
        )}
      </div>
    </div>
  );
}
