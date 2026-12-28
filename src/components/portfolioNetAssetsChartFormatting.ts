import { buildNetAssetsPeriodBounds } from '../domain/portfolioNetAssetsChart';
import type { BrokerNetAssetsObservation } from '../types/portfolio';
import type { PortfolioPerformancePeriodPreference } from '../services/storage';
import { getAppLanguage } from '../services/i18n';
import { getDateTimeFormatter, getNumberFormatter } from '../utils/intlFormatters';

export interface NetAssetsRangeBounds {
  startAt: number;
  endAt: number;
}

export const NET_ASSETS_DAY_MS = 86_400_000;
export const NET_ASSETS_PLOT_LEFT = 160;
export const NET_ASSETS_PLOT_RIGHT = 862;
export const NET_ASSETS_TOOLTIP_MAX_WIDTH = 188;
export const NET_ASSETS_TOOLTIP_AXIS_INSET = 26;

export function utcDateInputValue(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function defaultCustomNetAssetsRange(
  now = Date.now()
): Pick<PortfolioPerformancePeriodPreference, 'startDate' | 'endDate'> {
  const endAt = Math.max(0, Math.floor(now));
  return {
    startDate: utcDateInputValue(Math.max(0, endAt - 29 * NET_ASSETS_DAY_MS)),
    endDate: utcDateInputValue(endAt)
  };
}

export function formatUtcDate(timestamp: number): string {
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(timestamp));
}

export function formatUtcDateAxisTick(timestamp: number, selectedSpanMs: number): string {
  const options = selectedSpanMs < 2 * NET_ASSETS_DAY_MS
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const
    : selectedSpanMs <= 120 * NET_ASSETS_DAY_MS
      ? { month: 'short', day: 'numeric' } as const
      : { month: 'short', year: '2-digit' } as const;
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    ...options,
    timeZone: 'UTC'
  }).format(new Date(timestamp));
}

export function formatCompactAxisMoney(value: number, currency: string): string {
  const compact = Math.abs(value) >= 1_000;
  return getNumberFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    style: 'currency',
    currency,
    notation: compact ? 'compact' : 'standard',
    maximumFractionDigits: compact ? 1 : 2
  }).format(value);
}

export function formatPercentageChange(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const formatted = getNumberFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    maximumFractionDigits: 2
  }).format(value);
  return (value > 0 ? '+' : '') + formatted + '%';
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function rangeForPreference(
  preference: PortfolioPerformancePeriodPreference,
  observations: readonly Pick<BrokerNetAssetsObservation, 'timestamp'>[],
  now = Date.now()
): NetAssetsRangeBounds | null {
  const periodBounds = buildNetAssetsPeriodBounds(preference, now);
  if (!periodBounds || observations.length === 0) return null;

  // Derive the plotted domain from actual observations inside this exact
  // period. Do not let the calendar window create empty chart space before
  // the first report or after the latest report.
  const timestamps = observations
    .map(observation => observation.timestamp)
    .filter(timestamp =>
      Number.isSafeInteger(timestamp) &&
      timestamp > 0 &&
      timestamp >= periodBounds.startAt &&
      timestamp <= periodBounds.endAt
    )
    .sort((left, right) => left - right);
  if (timestamps.length === 0) return null;

  return {
    startAt: timestamps[0],
    endAt: timestamps[timestamps.length - 1]
  };
}

export function mapTimestampToNavigatorX(timestamp: number, bounds: NetAssetsRangeBounds): number {
  const span = bounds.endAt - bounds.startAt;
  if (span <= 0) return (NET_ASSETS_PLOT_LEFT + NET_ASSETS_PLOT_RIGHT) / 2;
  return NET_ASSETS_PLOT_LEFT +
    ((timestamp - bounds.startAt) / span) * (NET_ASSETS_PLOT_RIGHT - NET_ASSETS_PLOT_LEFT);
}

type NetAssetsChartTooltipSide = 'above' | 'below' | 'left' | 'right';

export interface NetAssetsChartTooltipPositionInput {
  containerWidth: number;
  containerHeight: number;
  anchorX: number;
  anchorY: number;
  pointX: number;
  pointY: number;
  tooltipWidth: number;
  tooltipHeight: number;
  padding?: number;
  gap?: number;
  bottomInset?: number;
}

export interface NetAssetsChartTooltipPosition {
  left: number;
  top: number;
  side: NetAssetsChartTooltipSide;
}

/** Choose the best cursor-adjacent side, keeping the tooltip clear of reserved chart-axis space. */
export function positionNetAssetsChartTooltip(
  input: NetAssetsChartTooltipPositionInput
): NetAssetsChartTooltipPosition {
  const width = Math.max(1, input.containerWidth);
  const height = Math.max(1, input.containerHeight);
  const padding = Math.max(0, input.padding ?? 8);
  const gap = Math.max(0, input.gap ?? 12);
  const bottomInset = Math.min(
    Math.max(0, input.bottomInset ?? 0),
    Math.max(0, height - padding * 2 - 1)
  );
  const bottomBoundary = height - padding - bottomInset;
  const tooltipWidth = Math.min(Math.max(1, input.tooltipWidth), Math.max(1, width - padding * 2));
  const tooltipHeight = Math.min(Math.max(1, input.tooltipHeight), Math.max(1, bottomBoundary - padding));
  const anchorX = Math.min(width - padding, Math.max(padding, input.anchorX));
  const anchorY = Math.min(height - padding, Math.max(padding, input.anchorY));
  const candidates: Array<{ side: NetAssetsChartTooltipSide; left: number; top: number; rank: number }> = [
    { side: 'above', left: anchorX - tooltipWidth / 2, top: anchorY - tooltipHeight - gap, rank: 0 },
    { side: 'below', left: anchorX - tooltipWidth / 2, top: anchorY + gap, rank: 1 },
    { side: 'right', left: anchorX + gap, top: anchorY - tooltipHeight / 2, rank: 2 },
    { side: 'left', left: anchorX - tooltipWidth - gap, top: anchorY - tooltipHeight / 2, rank: 3 }
  ];
  const score = (candidate: typeof candidates[number]): number => {
    const overflow =
      Math.max(0, padding - candidate.left) +
      Math.max(0, padding - candidate.top) +
      Math.max(0, candidate.left + tooltipWidth - (width - padding)) +
      Math.max(0, candidate.top + tooltipHeight - bottomBoundary);
    const radius = 14;
    const overlapWidth = Math.max(0,
      Math.min(candidate.left + tooltipWidth, input.pointX + radius) -
      Math.max(candidate.left, input.pointX - radius)
    );
    const overlapHeight = Math.max(0,
      Math.min(candidate.top + tooltipHeight, input.pointY + radius) -
      Math.max(candidate.top, input.pointY - radius)
    );
    return overflow * 10_000 + overlapWidth * overlapHeight * 100 + candidate.rank;
  };
  candidates.sort((left, right) => score(left) - score(right));
  const selected = candidates[0];
  return {
    left: Math.max(padding, Math.min(width - padding - tooltipWidth, selected.left)),
    top: Math.max(padding, Math.min(bottomBoundary - tooltipHeight, selected.top)),
    side: selected.side
  };
}
