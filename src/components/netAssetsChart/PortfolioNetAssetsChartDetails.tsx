import { InfoDisclosure } from '../InfoDisclosure';
import { formatUtcDate } from '../portfolioNetAssetsChartFormatting';
import { buildNetAssetsSvgPolylinePoints } from './netAssetsChartGeometry';
import type { NetAssetsChartViewModel } from './usePortfolioNetAssetsChart';

export interface PortfolioNetAssetsChartDetailsProps {
  viewModel: NetAssetsChartViewModel;
  label: (value: string) => string;
  formatMoney: (value: number, currency: string) => string;
}

export function PortfolioNetAssetsChartDetails({
  viewModel,
  label,
  formatMoney
}: PortfolioNetAssetsChartDetailsProps) {
  const {
    brokerObservationCount,
    geometry,
    first,
    latest,
    currency,
    periodPreference,
    bounds,
    navigatorGeometry,
    overallBounds,
    plotBounds,
    navigatorStartX,
    navigatorEndX,
    navigatorSelectionWidth,
    navigateRange,
    handleNavigatorPointerDown,
    handleNavigatorPointerMove,
    handleNavigatorPointerUp,
    handleNavigatorPointerCancel,
    handleNavigatorKeyDown
  } = viewModel;
  if (!geometry) return null;
  return (
<>
          {(brokerObservationCount > 0 || geometry.gaps.length > 0) && (
            <InfoDisclosure
              label={geometry.gaps.length > 0
                ? `${label('Historical coverage')} · ${label('Missing reports')}: ${geometry.gaps.reduce((total, gap) => total + gap.missingTradingDays, 0)}`
                : label('Historical coverage')}
              className="mt-2"
            >
              {brokerObservationCount > 0 && (
                <div class="flex flex-wrap gap-x-4 gap-y-1 text-[10px]" aria-label={label('Valuation source legend')} data-testid="net-assets-source-legend">
                  <span class="text-emerald-300">{label('Broker report (plotted)')}: {brokerObservationCount}</span>
                </div>
              )}
              {brokerObservationCount > 0 && (
                <div class="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500" data-testid="net-assets-observed-range">
                  <span class="space-y-0.5">
                    <span class="block">
                      {label('Available data')}: {formatUtcDate(first?.timestamp ?? latest?.timestamp ?? 0)} – {formatUtcDate(latest?.timestamp ?? 0)}
                    </span>
                    {periodPreference.period !== 'all' && bounds && (
                      <span class="block text-slate-500" data-testid="net-assets-selected-range">
                        {label('Selected period')}: {formatUtcDate(bounds.startAt)} – {formatUtcDate(bounds.endAt)}
                      </span>
                    )}
                    <span class="block text-slate-500">{label('Chart spans available broker observations only.')}</span>
                    <span class="block text-slate-500" data-testid="net-assets-report-cutoff-note">
                      {label('Broker reports use the 23:59 New York cutoff; weekends and U.S. market holidays are skipped.')}
                    </span>
                  </span>
                  {brokerObservationCount > 1 && (
                    <span class="font-mono tabular-nums text-slate-300">
                      {formatMoney(first?.netAssets ?? 0, currency)} → {formatMoney(latest?.netAssets ?? 0, currency)}
                    </span>
                  )}
                </div>
              )}
              {geometry.gaps.length > 0 && (
                <p class="mt-2 text-[10px] text-amber-300/90" role="status" data-testid="net-assets-missing-observations">
                  {label('Missing broker reports on expected trading days')}: {geometry.gaps.reduce((total, gap) => total + gap.missingTradingDays, 0)}.
                  {' '}{label('Line breaks show incomplete report sequences; weekends and exchange holidays are excluded.')}
                </p>
              )}
            </InfoDisclosure>
          )}

          {navigatorGeometry && overallBounds && plotBounds && (
            <InfoDisclosure label={label('Historical range navigator')} className="mt-3">
              <div data-testid="net-assets-range-navigator">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="text-[10px] text-slate-500">{label('Drag the selection to move through history. Drag either edge to resize it.')}</p>
                <div class="flex gap-1">
                  <button
                    type="button"
                    class="rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300 disabled:opacity-40"
                    disabled={plotBounds.startAt <= overallBounds.startAt}
                    onClick={() => navigateRange(-1)}
                  >
                    {label('Previous range')}
                  </button>
                  <button
                    type="button"
                    class="rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300 disabled:opacity-40"
                    disabled={plotBounds.endAt >= overallBounds.endAt}
                    onClick={() => navigateRange(1)}
                  >
                    {label('Next range')}
                  </button>
                  <button
                    type="button"
                    class="rounded border border-emerald-800 px-2 py-1 text-[10px] text-emerald-300 disabled:opacity-40"
                    disabled={plotBounds.endAt >= overallBounds.endAt}
                    onClick={() => navigateRange('latest')}
                  >
                    {label('Latest range')}
                  </button>
                </div>
              </div>
              <svg
                class="mt-2 block h-16 w-full touch-none select-none"
                viewBox="0 0 880 72"
                preserveAspectRatio="none"
                role="group"
                tabIndex={0}
                aria-label={label('Overview of all available broker observations. Use arrow keys to move the selected range.')}
                data-testid="net-assets-navigator-svg"
                onPointerDown={handleNavigatorPointerDown}
                onPointerMove={handleNavigatorPointerMove}
                onPointerUp={handleNavigatorPointerUp}
                onPointerCancel={handleNavigatorPointerCancel}
                onKeyDown={handleNavigatorKeyDown}
              >
                <rect x="160" y="3" width="702" height="66" rx="5" fill="#0f172a" stroke="#334155" />
                <g transform="translate(0 -2) scale(1 0.36)" pointerEvents="none">
                  {navigatorGeometry.segments.map((segment, index) => segment.length > 1 ? (
                    <polyline
                      key={'navigator-segment-' + index}
                      points={buildNetAssetsSvgPolylinePoints(segment)}
                      fill="none"
                      stroke="#64748b"
                      strokeWidth="4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ) : null)}
                </g>
                <rect
                  x={navigatorStartX}
                  y="4"
                  width={navigatorSelectionWidth}
                  height={64}
                  rx="4"
                  fill="#10b981"
                  fillOpacity="0.14"
                  stroke="#34d399"
                  strokeWidth="1.5"
                  data-nav-drag="pan"
                  data-testid="net-assets-navigator-selection"
                  class="cursor-grab active:cursor-grabbing"
                />
                <rect
                  x={navigatorStartX - 4}
                  y="3"
                  width="10"
                  height={66}
                  rx="2"
                  fill="#34d399"
                  data-nav-drag="start"
                  role="slider"
                  aria-label={label('Start of selected range')}
                  aria-valuemin={overallBounds.startAt}
                  aria-valuemax={overallBounds.endAt}
                  aria-valuenow={plotBounds.startAt}
                  aria-valuetext={formatUtcDate(plotBounds.startAt)}
                  class="cursor-ew-resize"
                />
                <rect
                  x={navigatorEndX - 6}
                  y="3"
                  width="10"
                  height={66}
                  rx="2"
                  fill="#34d399"
                  data-nav-drag="end"
                  role="slider"
                  aria-label={label('End of selected range')}
                  aria-valuemin={overallBounds.startAt}
                  aria-valuemax={overallBounds.endAt}
                  aria-valuenow={plotBounds.endAt}
                  aria-valuetext={formatUtcDate(plotBounds.endAt)}
                  class="cursor-ew-resize"
                />
              </svg>
              <div class="mt-1 flex justify-between text-[10px] text-slate-500">
                <span>{formatUtcDate(overallBounds.startAt)}</span>
                <span>{formatUtcDate(overallBounds.endAt)}</span>
              </div>
              </div>
            </InfoDisclosure>
          )}
          {brokerObservationCount === 1 && (
            <p class="mt-2 text-[10px] text-slate-500" role="status" data-testid="net-assets-single-observation">
              {label('One broker observation is available; a trend requires at least two.')}
            </p>
          )}
</>
  );
}
