import { findNearestNetAssetsTrendInputIndex, type NetAssetsTrendInput } from '../../domain/portfolioNetAssetsChart';
import type { BrokerNetAssetsObservation } from '../../types/portfolio';
import {
  NET_ASSETS_PLOT_LEFT,
  NET_ASSETS_PLOT_RIGHT,
  clamp
} from '../portfolioNetAssetsChartFormatting';
import type { NetAssetsRangeBounds } from '../portfolioNetAssetsChartFormatting';

export interface NetAssetsChartRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface NetAssetsChartSvgPoint {
  x: number;
  y: number;
}

export interface NetAssetsChartPointerPosition {
  timestamp: number;
  anchor: { x: number; y: number };
}

export interface MapNetAssetsChartPointerInput<T extends Pick<BrokerNetAssetsObservation, 'timestamp'>> {
  clientX: number;
  clientY: number;
  svgRect: NetAssetsChartRect;
  containerRect: NetAssetsChartRect;
  isNarrowViewport: boolean;
  plotBounds: NetAssetsRangeBounds | null;
  observations: readonly T[];
  chartInput: readonly NetAssetsTrendInput[];
}

export function getNetAssetsChartViewBoxWidth(isNarrowViewport: boolean): 440 | 880 {
  return isNarrowViewport ? 440 : 880;
}

export function scaleNetAssetsChartXAxisCoordinate(x: number, isNarrowViewport: boolean): number {
  return isNarrowViewport ? x * 0.5 : x;
}

export function buildNetAssetsSvgPolylinePoints(points: readonly NetAssetsChartSvgPoint[]): string {
  return points.map(point => point.x + ',' + point.y).join(' ');
}

/** Return endpoints and count from the already-filtered, sorted chart series. */
export function getNetAssetsSeriesSummary<T extends Pick<BrokerNetAssetsObservation, 'timestamp' | 'netAssets'>>(
  observations: readonly T[]
): { brokerObservationCount: number; first: T | null; latest: T | null } {
  const brokerObservationCount = observations.length;
  return {
    brokerObservationCount,
    first: observations[0] || null,
    latest: observations[brokerObservationCount - 1] || null
  };
}

/** Map a pointer through the SVG viewBox into the selected broker-report time range. */
export function mapNetAssetsChartPointer<T extends Pick<BrokerNetAssetsObservation, 'timestamp'>>(
  input: MapNetAssetsChartPointerInput<T>
): NetAssetsChartPointerPosition | null {
  if (!input.plotBounds || input.observations.length === 0) return null;
  const viewBoxWidth = getNetAssetsChartViewBoxWidth(input.isNarrowViewport);
  const scale = Math.min(input.svgRect.width / viewBoxWidth, input.svgRect.height / 212);
  const horizontalOffset = (input.svgRect.width - (viewBoxWidth * scale)) / 2;
  const svgX = clamp(
    (input.clientX - input.svgRect.left - horizontalOffset) / Math.max(0.001, scale),
    0,
    viewBoxWidth
  );
  const plotX = input.isNarrowViewport ? svgX * 2 : svgX;
  const fraction = clamp(
    (plotX - NET_ASSETS_PLOT_LEFT) / (NET_ASSETS_PLOT_RIGHT - NET_ASSETS_PLOT_LEFT),
    0,
    1
  );
  const timestamp = input.plotBounds.startAt +
    (fraction * (input.plotBounds.endAt - input.plotBounds.startAt));
  const index = findNearestNetAssetsTrendInputIndex(input.chartInput, timestamp);
  if (index < 0) return null;
  const observation = input.observations[index];
  if (!observation) return null;
  return {
    timestamp: observation.timestamp,
    anchor: {
      x: input.clientX - input.containerRect.left,
      y: input.clientY - input.containerRect.top
    }
  };
}
