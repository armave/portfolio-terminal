import type { MarketInsightsAnalystsViewModel } from './marketInsightsPresentation';

interface MarketInsightsAnalystsSectionProps {
  viewModel: MarketInsightsAnalystsViewModel;
}

/** Analyst targets and recent rating actions using a display-only view model. */
export function MarketInsightsAnalystsSection({ viewModel }: MarketInsightsAnalystsSectionProps) {
  return (
        <div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 border-b border-slate-800/60 pb-3">
            <div>
              <span class="text-slate-500 block text-[10px]">Mean</span>
              <span class="text-emerald-400 font-bold">
                ${viewModel.mean}
              </span>
            </div>
            <div>
              <span class="text-slate-500 block text-[10px]">High</span>
              <span class="text-emerald-400 font-bold">
                ${viewModel.high}
              </span>
            </div>
            <div>
              <span class="text-slate-500 block text-[10px]">Low</span>
              <span class="text-rose-400 font-bold">
                ${viewModel.low}
              </span>
            </div>
            <div>
              <span class="text-slate-500 block text-[10px]">Consensus</span>
              <span class="text-cyan-300 font-bold uppercase">
                {viewModel.consensus}
              </span>
            </div>
          </div>
          <div>
            <span class="text-[10px] text-slate-500 uppercase block mb-2">
              Recent Firm Actions
            </span>
            {viewModel.recentActions.length > 0 ? (
              viewModel.recentActions.map((u, idx) => {
                const fromToGrade = u.grade;
                return (
                  <div
                    key={idx}
                    class="flex justify-between items-center border-b border-slate-800/60 py-1.5 last:border-0"
                  >
                    <span class="text-slate-300">{u.firm}</span>
                    <span
                      class={`text-[10px] font-bold ${u.action === 'up'
                        ? 'text-emerald-400'
                        : u.action === 'down'
                          ? 'text-rose-400'
                          : 'text-cyan-400'
                        }`}
                    >
                      {fromToGrade}
                    </span>
                  </div>
                )
              })
            ) : (
              <div class="text-slate-500">No recent actions</div>
            )}
          </div>
        </div>
      );;
}
