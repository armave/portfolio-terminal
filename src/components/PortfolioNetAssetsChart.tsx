import type { BrokerNetAssetsObservation } from '../types/portfolio';
import { usePortfolioNetAssetsChart } from './netAssetsChart/usePortfolioNetAssetsChart';
import { PortfolioNetAssetsChartHeader } from './netAssetsChart/PortfolioNetAssetsChartHeader';
import { PortfolioNetAssetsChartControls } from './netAssetsChart/PortfolioNetAssetsChartControls';
import { PortfolioNetAssetsChartCanvas } from './netAssetsChart/PortfolioNetAssetsChartCanvas';
import { PortfolioNetAssetsChartDetails } from './netAssetsChart/PortfolioNetAssetsChartDetails';

interface PortfolioNetAssetsChartProps {
  observations: readonly BrokerNetAssetsObservation[];
  label: (value: string) => string;
  formatMoney: (value: number, currency: string) => string;
}

export function PortfolioNetAssetsChart({
  observations,
  label,
  formatMoney
}: PortfolioNetAssetsChartProps) {
  const viewModel = usePortfolioNetAssetsChart(observations);
  return (
    <section id="portfolioNetAssetsChart" class="mt-4 rounded-xl border border-slate-800 bg-slate-950/40 p-3 sm:p-4" data-testid="portfolio-net-assets-trend">
      <PortfolioNetAssetsChartHeader viewModel={viewModel} label={label} formatMoney={formatMoney} />
      <PortfolioNetAssetsChartControls viewModel={viewModel} label={label} />
      {!viewModel.bounds ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Select a valid date range.')}
        </p>
      ) : viewModel.brokerNetAssetsSnapshots.length === 0 ? (
        <p class="mt-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-400" role="status">
          {label('No broker-reported net assets observations for this period.')}
        </p>
      ) : !viewModel.geometry ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Net assets history contains invalid or duplicate observations.')}
        </p>
      ) : (
        <>
          <PortfolioNetAssetsChartCanvas viewModel={viewModel} label={label} formatMoney={formatMoney} />
          <PortfolioNetAssetsChartDetails viewModel={viewModel} label={label} formatMoney={formatMoney} />
        </>
      )}
    </section>
  );
}
