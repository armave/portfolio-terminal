import {
  buildNetAssetsObservedPlotBounds,
  buildNetAssetsPeriodBounds
} from '../domain/portfolioNetAssetsChart';
import type { BrokerNetAssetsObservation } from '../types/portfolio';
import type { PortfolioPerformancePeriodPreference } from '../services/storage';
import { getAppLanguage } from '../services/i18n';
import { getDateTimeFormatter } from '../utils/intlFormatters';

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
  return new Intl.NumberFormat(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    style: 'currency',
    currency,
    notation: compact ? 'compact' : 'standard',
    maximumFractionDigits: compact ? 1 : 2
  }).format(value);
}

export function formatPercentageChange(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const formatted = new Intl.NumberFormat(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    maximumFractionDigits: 2
  }).format(value);
  return (value > 0 ? '+' : '') + formatted + '%';
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function rangeForPreference(
  preference: PortfolioPerformancePeriodPreference,
  observations: readonly Pick<BrokerNetAssetsObservation, 'timestamp'>[]
): NetAssetsRangeBounds | null {
  const periodBounds = buildNetAssetsPeriodBounds(preference);
  if (!periodBounds || observations.length === 0) return null;
  return buildNetAssetsObservedPlotBounds(
    periodBounds,
    observations[0].timestamp,
    observations[observations.length - 1].timestamp
  );
}

export function mapTimestampToNavigatorX(timestamp: number, bounds: NetAssetsRangeBounds): number {
  const span = bounds.endAt - bounds.startAt;
  if (span <= 0) return (NET_ASSETS_PLOT_LEFT + NET_ASSETS_PLOT_RIGHT) / 2;
  return NET_ASSETS_PLOT_LEFT +
    ((timestamp - bounds.startAt) / span) * (NET_ASSETS_PLOT_RIGHT - NET_ASSETS_PLOT_LEFT);
}

export {
  positionNetAssetsChartTooltip
} from '../ui/netAssetsChartInspection';
export type {
  NetAssetsChartTooltipPosition,
  NetAssetsChartTooltipPositionInput
} from '../ui/netAssetsChartInspection';
