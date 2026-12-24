import { useRef } from 'preact/hooks';
import type { BrokerNetAssetsObservation } from '../types/portfolio';
import {
  NET_ASSETS_TOOLTIP_AXIS_INSET,
  NET_ASSETS_TOOLTIP_MAX_WIDTH,
  formatPercentageChange,
  formatUtcDate,
  positionNetAssetsChartTooltip
} from './portfolioNetAssetsChartFormatting';
import type { NetAssetsChartTooltipPosition } from './portfolioNetAssetsChartFormatting';

interface NetAssetsElementRef<T> {
  current: T | null;
}

export interface PortfolioNetAssetsTooltipProps {
  activeObservation: BrokerNetAssetsObservation;
  previousObservation: { timestamp: number } | null;
  percentageChange: number | null;
  anchor: { x: number; y: number } | null;
  activeGeometryPoint: { x: number; y: number } | null;
  isNarrowViewport: boolean;
  chartContainerRef: NetAssetsElementRef<HTMLDivElement>;
  chartSvgRef: NetAssetsElementRef<SVGSVGElement>;
  label: (value: string) => string;
  formatMoney: (value: number, currency: string) => string;
}

export function PortfolioNetAssetsTooltip({
  activeObservation,
  previousObservation,
  percentageChange,
  anchor,
  activeGeometryPoint,
  isNarrowViewport,
  chartContainerRef,
  chartSvgRef,
  label,
  formatMoney
}: PortfolioNetAssetsTooltipProps) {
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const containerRect = chartContainerRef.current?.getBoundingClientRect();
  const svgRect = chartSvgRef.current?.getBoundingClientRect();
  let pointAnchor = anchor;
  const viewBoxWidth = isNarrowViewport ? 440 : 880;
  const scale = svgRect
    ? Math.min(svgRect.width / viewBoxWidth, svgRect.height / 212)
    : 1;
  const horizontalOffset = svgRect ? (svgRect.width - viewBoxWidth * scale) / 2 : 0;
  const verticalOffset = svgRect ? (svgRect.height - 212 * scale) / 2 : 0;
  const svgPointX = activeGeometryPoint
    ? (isNarrowViewport ? activeGeometryPoint.x * 0.5 : activeGeometryPoint.x)
    : 0;
  const pointX = containerRect && svgRect && activeGeometryPoint
    ? svgRect.left - containerRect.left + horizontalOffset + svgPointX * scale
    : pointAnchor?.x ?? 0;
  const pointY = containerRect && svgRect && activeGeometryPoint
    ? svgRect.top - containerRect.top + verticalOffset + activeGeometryPoint.y * scale
    : pointAnchor?.y ?? 0;
  if (!pointAnchor && activeGeometryPoint) pointAnchor = { x: pointX, y: pointY };
  if (!containerRect || !pointAnchor) return null;
  const tooltipWidth = tooltipRef.current?.offsetWidth ||
    Math.min(NET_ASSETS_TOOLTIP_MAX_WIDTH, Math.max(1, containerRect.width - 16));
  const tooltipHeight = tooltipRef.current?.offsetHeight || 120;
  const position: NetAssetsChartTooltipPosition = positionNetAssetsChartTooltip({
    containerWidth: containerRect.width,
    containerHeight: containerRect.height,
    anchorX: pointAnchor.x,
    anchorY: pointAnchor.y,
    pointX,
    pointY,
    tooltipWidth,
    tooltipHeight,
    bottomInset: NET_ASSETS_TOOLTIP_AXIS_INSET
  });

  return (
    <div
      ref={tooltipRef}
      class="net-assets-inspection-tooltip"
      style={{ left: position.left + 'px', top: position.top + 'px' }}
      role="tooltip"
      data-testid="net-assets-inspection-tooltip"
      data-tooltip-side={position.side}
    >
      <div class="text-[10px] font-semibold tracking-wide text-fuchsia-200">
        {formatUtcDate(activeObservation.timestamp)}
      </div>
      <div class="mt-0.5 flex min-w-0 items-baseline justify-between gap-2 whitespace-nowrap">
        <span class="text-sm font-bold tabular-nums text-white">
          {formatMoney(activeObservation.netAssets, 'USD')}
        </span>
        <span
          class="shrink-0 text-[10px] font-semibold tabular-nums text-slate-100"
          aria-label={label('Change %')}
          data-testid="net-assets-tooltip-change-percent"
        >
          {formatPercentageChange(percentageChange)}
        </span>
      </div>
      <div class="mt-1 text-[9px] text-slate-500">
        {previousObservation
          ? label('Previous report') + ': ' + formatUtcDate(previousObservation.timestamp)
          : label('No previous broker report')}
      </div>
    </div>
  );
}
