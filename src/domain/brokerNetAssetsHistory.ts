import type { BrokerNetAssetsObservation } from '../types/portfolio';
import { isTradingDay } from './tradingCalendar';

const DAY_MS = 86_400_000;
const MAX_BROKER_NET_ASSETS_OBSERVATIONS = 1095;

function isValidBrokerReportDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

/**
 * Resolve the history backfill horizon without letting newer performance captures
 * truncate older broker-report history. Existing valuations may extend the range
 * when they predate the portfolio start date.
 */
export function resolveBrokerNetAssetsHistoryStartDate(
  portfolioStartDate: string | undefined,
  performanceValuationTimestamps: readonly number[]
): string | null {
  const candidates: string[] = [];
  if (isValidBrokerReportDate(portfolioStartDate)) candidates.push(portfolioStartDate);

  for (const timestamp of performanceValuationTimestamps) {
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) continue;
    const date = new Date(timestamp);
    if (Number.isFinite(date.getTime())) candidates.push(date.toISOString().slice(0, 10));
  }

  candidates.sort();
  return candidates[0] || null;
}

export function isBrokerNetAssetsObservation(value: unknown): value is BrokerNetAssetsObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const reportDate = row.reportDate;
  if (!isValidBrokerReportDate(reportDate)) return false;
  const timestamp = Date.parse(reportDate + 'T00:00:00.000Z');
  return Number.isSafeInteger(row.timestamp) &&
    row.timestamp === timestamp &&
    typeof row.netAssets === 'number' && Number.isFinite(row.netAssets) &&
    row.currency === 'USD' &&
    row.source === 'tradenet-broker-report' &&
    row.reportType === 'account_at_end' &&
    row.timePeriod === '23:59:59' &&
    Number.isSafeInteger(row.receivedAt) && Number(row.receivedAt) > 0;
}

export function mergeBrokerNetAssetsHistory(
  existing: readonly BrokerNetAssetsObservation[],
  incoming: BrokerNetAssetsObservation
): BrokerNetAssetsObservation[] {
  if (!isBrokerNetAssetsObservation(incoming)) return existing.slice();
  const byDate = new Map<string, BrokerNetAssetsObservation>();
  for (const observation of existing) {
    if (isBrokerNetAssetsObservation(observation)) byDate.set(observation.reportDate, observation);
  }
  const previous = byDate.get(incoming.reportDate);
  if (!previous || incoming.receivedAt >= previous.receivedAt) {
    byDate.set(incoming.reportDate, incoming);
  }
  return [...byDate.values()]
    .sort((left, right) => left.reportDate.localeCompare(right.reportDate))
    .slice(-MAX_BROKER_NET_ASSETS_OBSERVATIONS);
}

function dateOnlyAt(timestamp: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(timestamp));
  const part = (type: string) => parts.find(value => value.type === type)?.value || '';
  return part('year') + '-' + part('month') + '-' + part('day');
}

function shiftDateOnly(date: string, days: number): string {
  const timestamp = Date.parse(date + 'T00:00:00.000Z') + days * DAY_MS;
  return new Date(timestamp).toISOString().slice(0, 10);
}

/** Most recent completed New York calendar-day report cut (23:59:59 ET). */
export function getLatestCompletedBrokerReportDate(now = Date.now()): string {
  let date = shiftDateOnly(dateOnlyAt(now, 'America/New_York'), -1);
  while (true) {
    if (isTradingDay(new Date(date + 'T12:00:00.000Z'))) return date;
    date = shiftDateOnly(date, -1);
  }
}

export function listBrokerReportBusinessDates(startDate: string, endDate: string): string[] {
  const startAt = Date.parse(startDate + 'T00:00:00.000Z');
  const endAt = Date.parse(endDate + 'T00:00:00.000Z');
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) ||
      new Date(startAt).toISOString().slice(0, 10) !== startDate ||
      new Date(endAt).toISOString().slice(0, 10) !== endDate ||
      startAt > endAt) return [];

  const dates: string[] = [];
  for (let timestamp = startAt; timestamp <= endAt; timestamp += DAY_MS) {
    if (isTradingDay(new Date(timestamp + 12 * 60 * 60 * 1000))) {
      dates.push(new Date(timestamp).toISOString().slice(0, 10));
    }
  }
  return dates.slice(-MAX_BROKER_NET_ASSETS_OBSERVATIONS);
}
