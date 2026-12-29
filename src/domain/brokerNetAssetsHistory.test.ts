import { describe, expect, it } from 'vitest';
import {
  getLatestCompletedBrokerReportDate,
  getBrokerReportCutTimestamp,
  isBrokerNetAssetsObservation,
  resolveBrokerNetAssetsHistoryStartDate,
  listBrokerReportBusinessDates,
  mergeBrokerNetAssetsHistory
} from './brokerNetAssetsHistory';
import type { BrokerNetAssetsObservation } from '../types/portfolio';
import { parseFreedomCashflowDate } from './freedomCashflows';

function observation(reportDate: string, netAssets: number, receivedAt = 1): BrokerNetAssetsObservation {
  return {
    reportDate,
    timestamp: Date.parse(reportDate + 'T00:00:00.000Z'),
    netAssets,
    currency: 'USD',
    source: 'tradenet-broker-report',
    reportType: 'account_at_end',
    timePeriod: '23:59:59',
    receivedAt
  };
}

describe('broker Net Assets history range', () => {
  it('starts at portfolio inception when performance captures began later', () => {
    expect(resolveBrokerNetAssetsHistoryStartDate('2024-11-21', [
      Date.parse('2026-11-18T00:00:00.000Z'),
      Date.parse('2026-12-22T00:00:00.000Z')
    ])).toBe('2024-11-21');
  });

  it('includes earlier broker trade, cashflow and selected-period dates', () => {
    expect(resolveBrokerNetAssetsHistoryStartDate('2026-01-01', [
      Date.parse('2026-01-05T00:00:00.000Z')
    ], [
      '2024-09-26T17:41:30.000',
      '2025-03-11',
      Date.parse('2025-01-03T00:00:00.000Z')
    ])).toBe('2024-09-26');
  });

  it('accepts the all-time epoch boundary and rejects normalized invalid date strings', () => {
    expect(resolveBrokerNetAssetsHistoryStartDate(undefined, [], [0])).toBe('1970-01-01');
    expect(resolveBrokerNetAssetsHistoryStartDate(undefined, [], ['2026-02-30'])).toBeNull();
  });

  it('uses the normalized broker trade and cashflow date parser for non-ISO dates', () => {
    const tradeDate = parseFreedomCashflowDate('26.09.2024')?.timestamp;
    const cashflowDate = parseFreedomCashflowDate('45555')?.timestamp;
    expect(resolveBrokerNetAssetsHistoryStartDate('2026-01-01', [], [
      tradeDate,
      cashflowDate
    ])).toBe('2024-09-20');
  });

  it('preserves an earlier valuation date and ignores invalid date/timestamp candidates', () => {
    expect(resolveBrokerNetAssetsHistoryStartDate('2026-01-01', [
      Date.parse('2025-11-20T23:59:59.000Z'),
      Number.NaN,
      -1,
      Number.MAX_SAFE_INTEGER
    ], ['2025-02-30', 'not-a-date', null, undefined])).toBe('2025-11-20');
    expect(resolveBrokerNetAssetsHistoryStartDate('2026-02-30', [
      Number.NaN,
      -1,
      Number.MAX_SAFE_INTEGER
    ])).toBeNull();
  });
});

describe('broker-reported Net Assets observations', () => {
  it('accepts finite broker values including zero and rejects estimates or malformed dates', () => {
    expect(isBrokerNetAssetsObservation(observation('2026-12-22', 0))).toBe(true);
    expect(isBrokerNetAssetsObservation({ ...observation('2026-12-22', 10), source: 'app-derived' })).toBe(false);
    expect(isBrokerNetAssetsObservation({ ...observation('2026-02-30', 10), timestamp: 1 })).toBe(false);
    expect(isBrokerNetAssetsObservation({ ...observation('2026-12-22', Number.NaN) })).toBe(false);
  });

  it.each([
    ['2026-03-06', '2026-03-07T04:59:59.000Z'],
    ['2026-03-09', '2026-03-10T03:59:59.000Z'],
    ['2026-11-02', '2026-11-03T04:59:59.000Z']
  ])('resolves the New York report cut for %s across DST', (reportDate, expectedCut) => {
    expect(getBrokerReportCutTimestamp(reportDate)).toBe(Date.parse(expectedCut));
  });

  it('rejects an invalid date when resolving the New York report cut', () => {
    expect(getBrokerReportCutTimestamp('2026-02-30')).toBeNull();
  });

  it('merges by report date, keeps the latest receipt, sorts, and preserves zero', () => {
    const older = observation('2026-12-22', 8200, 1);
    const newer = observation('2026-12-22', 0, 2);
    const next = observation('2026-12-23', 8300, 3);
    expect(mergeBrokerNetAssetsHistory([older], newer)).toEqual([newer]);
    expect(mergeBrokerNetAssetsHistory([next, older], newer)).toEqual([newer, next]);
    expect(mergeBrokerNetAssetsHistory([newer], observation('2026-12-22', 9000, 1))).toEqual([newer]);
  });

  it('enumerates the full inception-to-end trading-date window beyond 1,095 observations', () => {
    const dates = listBrokerReportBusinessDates('2000-01-01', '2026-12-22');
    expect(dates.length).toBeGreaterThan(1_095);
    expect(dates[0]).toBe('2000-01-03');
    expect(dates[dates.length - 1]).toBe('2026-12-22');
  });

  it('retains older broker observations when the local series exceeds 1,095 dates', () => {
    const dayMs = 86_400_000;
    const existing = Array.from({ length: 1_100 }, (_, index) => {
      const date = new Date(Date.UTC(2020, 0, 1) + index * dayMs).toISOString().slice(0, 10);
      return observation(date, index, index + 1);
    });
    const incoming = observation('2023-01-05', 1_101, 1_101);
    const merged = mergeBrokerNetAssetsHistory(existing, incoming);

    expect(merged).toHaveLength(1_101);
    expect(merged[0]).toEqual(existing[0]);
    expect(merged[merged.length - 1]).toEqual(incoming);
  });

  it('uses the last completed New York day cut and skips weekends in backfill dates', () => {
    expect(getLatestCompletedBrokerReportDate(Date.parse('2026-12-23T00:13:00Z'))).toBe('2026-12-21');
    // Screenshot timestamp: 00:03 in Yerevan is still 15:03 on Dec 24 in New York.
    expect(getLatestCompletedBrokerReportDate(Date.parse('2026-12-24T20:03:26Z'))).toBe('2026-12-23');
    // The Dec 24 cut is complete after midnight in New York; Christmas itself is skipped.
    expect(getLatestCompletedBrokerReportDate(Date.parse('2026-12-25T06:15:00Z'))).toBe('2026-12-24');
    expect(getLatestCompletedBrokerReportDate(Date.parse('2026-12-26T06:15:00Z'))).toBe('2026-12-24');
    expect(listBrokerReportBusinessDates('2026-12-18', '2026-12-28')).toEqual([
      '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28'
    ]);
    expect(listBrokerReportBusinessDates('2026-12-24', '2026-12-28')).toEqual([
      '2026-12-24', '2026-12-28'
    ]);
  });
});
