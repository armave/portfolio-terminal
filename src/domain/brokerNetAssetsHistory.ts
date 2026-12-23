import type { BrokerNetAssetsObservation } from '../types/portfolio';

const DAY_MS = 86_400_000;
const MAX_BROKER_NET_ASSETS_OBSERVATIONS = 1095;

export function isBrokerNetAssetsObservation(value: unknown): value is BrokerNetAssetsObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const reportDate = row.reportDate;
  if (typeof reportDate !== 'string' || !/^\\d{4}-\\d{2}-\\d{2}$/.test(reportDate)) return false;
  const timestamp = Date.parse(reportDate + 'T00:00:00.000Z');
  return Number.isSafeInteger(row.timestamp) &&
    row.timestamp === timestamp &&
    new Date(timestamp).toISOString().slice(0, 10) === reportDate &&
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
    const weekday = new Date(date + 'T00:00:00.000Z').getUTCDay();
    if (weekday !== 0 && weekday !== 6) return date;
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
    const weekday = new Date(timestamp).getUTCDay();
    if (weekday !== 0 && weekday !== 6) dates.push(new Date(timestamp).toISOString().slice(0, 10));
  }
  return dates.slice(-MAX_BROKER_NET_ASSETS_OBSERVATIONS);
}
