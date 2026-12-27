import { clamp, formatCompactAxisMoney, formatUtcDate, formatUtcDateAxisTick } from '../portfolioNetAssetsChartFormatting';
import { PortfolioNetAssetsTooltip } from '../PortfolioNetAssetsTooltip';
import {
  buildNetAssetsSvgPolylinePoints,
  getNetAssetsChartViewBoxWidth,
  scaleNetAssetsChartXAxisCoordinate
} from './netAssetsChartGeometry';
import type { NetAssetsChartViewModel } from './usePortfolioNetAssetsChart';

export interface PortfolioNetAssetsChartCanvasProps {
  viewModel: NetAssetsChartViewModel;
  label: (value: string) => string;
  formatMoney: (value: number, currency: string) => string;
}

export function PortfolioNetAssetsChartCanvas({
  viewModel,
  label,
  formatMoney
}: PortfolioNetAssetsChartCanvasProps) {
  const {
    geometry,
    isNarrowViewport,
    activeGeometryPoint,
    activeObservation,
    previousObservation,
    observationInspection,
    inspectionState,
    chartContainerRef,
    chartSvgRef,
    handleChartPointerDown,
    handleChartPointerMove,
    handleChartPointerUp,
    handleChartPointerCancel,
    handleChartKeyDown,
    dispatchInspection,
    currency,
    plotBounds
  } = viewModel;
  if (!geometry) return null;
  return (
          <div class="mt-3 min-w-0" role="region" aria-label={label('Net assets')}>
            <div class="net-assets-chart-surface min-w-0" ref={chartContainerRef} data-testid="net-assets-chart-surface">
            <svg
              ref={chartSvgRef}
              class="block h-52 min-w-0 w-full touch-pan-y text-fuchsia-300"
              viewBox={'0 0 ' + getNetAssetsChartViewBoxWidth(isNarrowViewport) + ' 212'}
              role="group"
              tabIndex={0}
              aria-label={label('Net assets chart. Use left and right arrow keys to inspect broker observations.')}
              data-testid="portfolio-net-assets-svg"
              onPointerDown={handleChartPointerDown}
              onPointerMove={handleChartPointerMove}
              onPointerUp={handleChartPointerUp}
              onPointerCancel={handleChartPointerCancel}
              onPointerLeave={() => dispatchInspection({ type: 'pointer-leave' })}
              onKeyDown={handleChartKeyDown}
            >
              <title>{label('Net assets')}</title>
              <g transform={isNarrowViewport ? 'scale(0.5 1)' : undefined}>
                {geometry.gridlines.map((line, index) => (
                  <line
                    key={index}
                    x1="160"
                    x2="862"
                    y1={line.y}
                    y2={line.y}
                    stroke="currentColor"
                    strokeDasharray="3 5"
                    class="text-slate-700"
                  />
                ))}
                {geometry.gaps.map(gap => (
                  <rect
                    key={gap.startAt + ':' + gap.endAt}
                    x={gap.startX}
                    y="18"
                    width={Math.max(2, gap.endX - gap.startX)}
                    height="160"
                    fill="#f59e0b"
                    opacity="0.08"
                    data-testid="net-assets-missing-gap"
                  >
                    <title>
                      {gap.missingTradingDays} {label('Missing broker reports on expected trading days')}
                    </title>
                  </rect>
                ))}
                {geometry.segments.map((segment, index) => segment.length > 1 ? (
                  <polyline
                    key={'segment-' + index}
                    points={buildNetAssetsSvgPolylinePoints(segment)}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    data-testid="net-assets-observation"
                    data-valuation-source="broker"
                  />
                ) : (
                  <circle
                    key={'single-' + index}
                    cx={segment[0].x}
                    cy={segment[0].y}
                    r="2.5"
                    fill="currentColor"
                    data-valuation-source="broker"
                  />
                ))}
                {activeGeometryPoint && (
                  <g data-testid="net-assets-crosshair" pointerEvents="none">
                    <line
                      x1={activeGeometryPoint.x}
                      x2={activeGeometryPoint.x}
                      y1="18"
                      y2="178"
                      stroke="#6ee7b7"
                      strokeDasharray="3 4"
                      strokeWidth="1.25"
                      opacity="0.9"
                    />
                    <line
                      x1="160"
                      x2="862"
                      y1={activeGeometryPoint.y}
                      y2={activeGeometryPoint.y}
                      stroke="#6ee7b7"
                      strokeDasharray="3 4"
                      strokeWidth="1.25"
                      opacity="0.75"
                    />
                    <circle
                      cx={activeGeometryPoint.x}
                      cy={activeGeometryPoint.y}
                      r="11"
                      fill="#f0abfc"
                      opacity="0.18"
                      class="net-assets-chart-active-marker-glow"
                    />
                    <circle
                      cx={activeGeometryPoint.x}
                      cy={activeGeometryPoint.y}
                      r="6.5"
                      fill="#f0abfc"
                      stroke="#fff"
                      strokeWidth="1.75"
                    />
                  </g>
                )}
                {geometry.dateAxisTicks.map(tick => (
                  <line
                    key={tick.timestamp}
                    x1={tick.x}
                    x2={tick.x}
                    y1="178"
                    y2="184"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    class="text-slate-400"
                  />
                ))}
              </g>
              <g aria-label={label('Net assets value axis')} data-testid="net-assets-value-axis">
                {geometry.gridlines.map((line, index) => (
                  <text
                    key={index}
                    x={isNarrowViewport ? 76 : 152}
                    y={line.y + 4}
                    textAnchor="end"
                    class="fill-slate-300"
                    fontSize={isNarrowViewport ? 12 : 11}
                    fontWeight="600"
                  >
                    {formatCompactAxisMoney(line.value, currency)}
                    <title>{formatMoney(line.value, currency)}</title>
                  </text>
                ))}
              </g>
              {activeObservation && activeGeometryPoint && (
                <g data-testid="net-assets-active-value-label" pointerEvents="none">
                  <rect
                    x={isNarrowViewport ? 2 : 82}
                    y={clamp(activeGeometryPoint.y - 10, 18, 160)}
                    width={isNarrowViewport ? 72 : 68}
                    height="20"
                    rx="4"
                    fill="#0f766e"
                    stroke="#5eead4"
                    strokeWidth="0.8"
                  />
                  <text
                    x={isNarrowViewport ? 38 : 116}
                    y={clamp(activeGeometryPoint.y + 4, 32, 174)}
                    textAnchor="middle"
                    fill="#f0fdfa"
                    fontSize={isNarrowViewport ? 10 : 9}
                    fontWeight="700"
                  >
                    {formatCompactAxisMoney(activeObservation.netAssets, currency)}
                  </text>
                </g>
              )}
              <g aria-label={label('Net assets date axis')} data-testid="net-assets-date-axis">
                {geometry.dateAxisTicks.map((tick, index) => (
                  <g key={tick.timestamp} data-testid="net-assets-date-tick">
                    <text
                      x={scaleNetAssetsChartXAxisCoordinate(tick.x, isNarrowViewport)}
                      y="200"
                      textAnchor={index === 0 ? 'start' : index === geometry.dateAxisTicks.length - 1 ? 'end' : 'middle'}
                      class="fill-slate-300"
                      fontSize={isNarrowViewport ? 12 : 11}
                      fontWeight="600"
                    >
                      {formatUtcDateAxisTick(tick.timestamp, (plotBounds?.endAt ?? tick.timestamp) - (plotBounds?.startAt ?? tick.timestamp))}
                      <title>{formatUtcDate(tick.timestamp)}</title>
                    </text>
                  </g>
                ))}
              </g>

            </svg>
            {activeObservation && observationInspection && (
              <PortfolioNetAssetsTooltip
                activeObservation={activeObservation}
                previousObservation={previousObservation}
                percentageChange={observationInspection.percentageChange}
                anchor={inspectionState.anchor}
                activeGeometryPoint={activeGeometryPoint}
                isNarrowViewport={isNarrowViewport}
                chartContainerRef={chartContainerRef}
                chartSvgRef={chartSvgRef}
                label={label}
                formatMoney={formatMoney}
              />
            )}
            </div>
          </div>
  );
}
