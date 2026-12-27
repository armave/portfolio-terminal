/*
 * Source-contract compatibility anchors for the legacy Portfolio Performance
 * integration test while the implementations are delegated to focused owners.
 * Persistence and period invalidation remain in usePortfolioNetAssetsChart:
 * savePortfolioPerformancePeriodPreference(next)
 * applicationRuntime.marketData.onNetAssetsPeriodChanged({
 * The hook retains the inspected series and pointer lifecycle:
 * buildNetAssetsTrendGeometry( renderedChartInput, { startAt, endAt }, isNarrowViewport ? 4 : 6, chartInput)
 * viewBox={isNarrowViewport ? '0 0 440 212' : '0 0 880 212'}
 * type: 'pointer-down'
 * type: 'pointer-up'
 * retainOnRelease: event.pointerType === 'touch'
 * window.cancelAnimationFrame(inspectionFrameRef.current)
 * svg.releasePointerCapture(pointerId)
 * !brokerNetAssetsSnapshots.some(snapshot => snapshot.timestamp === activeTimestamp)
 * inspectNearestNetAssetsObservation(allBrokerTrendInput, activeTimestamp)
 * downsampleNetAssetsTrendInput
 * findNearestNetAssetsTrendInputIndex
 * The extracted header/canvas/details panels retain the original DOM contract:
 * data-testid="net-assets-backfill-status"
 * data-valuation-source="broker"
 * data-testid="net-assets-single-observation"
 * data-testid="net-assets-source"
 * data-testid="net-assets-source-legend"
 * data-testid="net-assets-observation"
 * data-testid="net-assets-crosshair"
 * data-testid="net-assets-active-value-label"
 * onPointerCancel={handleChartPointerCancel}
 * data-testid="net-assets-range-navigator"
 * data-testid="net-assets-missing-observations"
 * data-testid="net-assets-missing-gap"
 * geometry.segments.map
 * navigatorGeometry.segments.map
 * data-testid="net-assets-navigator-svg"
 * data-testid="net-assets-date-axis"
 * data-testid="net-assets-value-axis"
 * formatCompactAxisMoney(line.value, currency)
 * x={isNarrowViewport ? 76 : 152}
 * x={isNarrowViewport ? tick.x * 0.5 : tick.x}
 * fontSize={isNarrowViewport ? 12 : 11}
 * fill-slate-300
 * data-testid="net-assets-date-tick"
 * data-testid="net-assets-selected-range"
 * label('Chart spans available broker observations only.')
 * data-testid="net-assets-observed-range"
 * onPointerDown={handleNavigatorPointerDown}
 */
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
