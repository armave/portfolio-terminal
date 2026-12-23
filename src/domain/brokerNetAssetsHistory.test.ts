import { describe, expect, it } from 'vitest';
import {
  getLatestCompletedBrokerReportDate,
  isBrokerNetAssetsObservation,
  listBrokerReportBusinessDates,
  mergeBrokerNetAssetsHistory
} from './brokerNetAssetsHistory';
import type { BrokerNetAssetsObservation } from '../types/portfolio';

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

describe('broker-reported Net Assets observations', () => {
  it('accepts finite broker values including zero and rejects estimates or malformed dates', () => {
    expect(isBrokerNetAssetsObservation(observation('2026-12-22', 0))).toBe(true);
    expect(isBrokerNetAssetsObservation({ ...observation('2026-12-22', 10), source: 'app-derived' })).toBe(false);
    expect(isBrokerNetAssetsObservation({ ...observation('2026-02-30', 10), timestamp: 1 })).toBe(false);
    expect(isBrokerNetAssetsObservation({ ...observation('2026-12-22', Number.NaN) })).toBe(false);
  });

  it('merges by report date, keeps the latest receipt, sorts, and preserves zero', () => {
    const older = observation('2026-12-22', 8200, 1);
    const newer = observation('2026-12-22', 0, 2);
    const next = observation('2026-12-23', 8300, 3);
    expect(mergeBrokerNetAssetsHistory([older], newer)).toEqual([newer]);
    expect(mergeBrokerNetAssetsHistory([next, older], newer)).toEqual([newer, next]);
    expect(mergeBrokerNetAssetsHistory([newer], observation('2026-12-22', 9000, 1))).toEqual([newer]);
  });

  it('uses the last completed New York day cut and skips weekends in backfill dates', () => {
    expect(getLatestCompletedBrokerReportDate(Date.parse('2026-12-23T00:13:00Z'))).toBe('2026-12-21');
    expect(listBrokerReportBusinessDates('2026-12-18', '2026-12-28')).toEqual([
      '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28'
    ]);
    expect(listBrokerReportBusinessDates('2026-12-24', '2026-12-28')).toEqual([
      '2026-12-24', '2026-12-28'
    ]);
  });
});
