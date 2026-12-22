import { describe, expect, it } from 'vitest';
import type { PortfolioPerformanceValuationSnapshot } from '../types/portfolio';
import {
  buildNetAssetsPeriodBounds,
  buildNetAssetsTrendGeometry,
  selectBrokerNetAssetsSnapshots
} from './portfolioNetAssetsChart';

describe('broker-only Net Assets chart selection', () => {
  function makeSnapshot(
    timestamp: number,
    source?: 'broker' | 'app-derived'
  ): PortfolioPerformanceValuationSnapshot {
    return {
      timestamp,
      equity: 100 + timestamp,
      currency: 'USD',
      quality: timestamp === 3 ? 'provisional' : 'current',
      ...(source ? { source } : {}),
      cashflowHistoryComplete: true,
      items: [{ key: 'cash', value: 100 + timestamp }],
      pricedHoldings: 0,
      unpricedHoldings: 0,
      provider: 'freedom-tradenet',
      brokerObservedAt: timestamp,
      brokerReceivedAt: timestamp
    };
  }

  it('excludes app estimates and legacy snapshots while retaining provisional broker observations', () => {
    const legacy = makeSnapshot(1);
    const fallback = makeSnapshot(2, 'app-derived');
    const provisionalBroker = makeSnapshot(3, 'broker');
    const currentBroker = makeSnapshot(4, 'broker');
    const input = [legacy, fallback, provisionalBroker, currentBroker];

    expect(selectBrokerNetAssetsSnapshots(input)).toEqual([provisionalBroker, currentBroker]);
    expect(input).toEqual([legacy, fallback, provisionalBroker, currentBroker]);
  });
});

describe('Net Assets period bounds', () => {
  const now = Date.UTC(2026, 11, 22, 12);

  it('resolves Month and Year-to-date to UTC calendar starts', () => {
    expect(buildNetAssetsPeriodBounds({ period: 'month' }, now)).toEqual({
      startAt: Date.UTC(2026, 11, 1),
      endAt: now
    });
    expect(buildNetAssetsPeriodBounds({ period: 'ytd' }, now)).toEqual({
      startAt: Date.UTC(2026, 0, 1),
      endAt: now
    });
  });

  it('resolves a rolling seven-day week and the complete available history', () => {
    expect(buildNetAssetsPeriodBounds({ period: 'week' }, now)).toEqual({
      startAt: now - 7 * 86_400_000,
      endAt: now
    });
    expect(buildNetAssetsPeriodBounds({ period: 'all' }, now)).toEqual({
      startAt: 0,
      endAt: now
    });
  });

  it('uses a rolling 365-day window and validates inclusive custom dates', () => {
    expect(buildNetAssetsPeriodBounds({ period: 'year' }, now)).toEqual({
      startAt: now - 365 * 86_400_000,
      endAt: now
    });
    expect(buildNetAssetsPeriodBounds({
      period: 'custom',
      startDate: '2026-02-01',
      endDate: '2026-02-02'
    }, now)).toEqual({
      startAt: Date.UTC(2026, 1, 1),
      endAt: Date.UTC(2026, 1, 3) - 1
    });
    expect(buildNetAssetsPeriodBounds({
      period: 'custom',
      startDate: '2026-02-31',
      endDate: '2026-03-01'
    }, now)).toBeNull();
    expect(buildNetAssetsPeriodBounds({
      period: 'custom',
      startDate: '2026-03-02',
      endDate: '2026-03-01'
    }, now)).toBeNull();
  });
});

describe('Net Assets trend geometry', () => {
  it('plots the supplied equity amounts in timestamp order without mutating the source', () => {
    const points = [
      { timestamp: Date.UTC(2026, 1, 2), equity: 1_250 },
      { timestamp: Date.UTC(2026, 1, 1), equity: 1_000 },
      { timestamp: Date.UTC(2026, 1, 3), equity: 1_400 }
    ];
    const original = points.slice();
    const geometry = buildNetAssetsTrendGeometry(points);

    expect(geometry?.points.map(point => point.equity)).toEqual([1_000, 1_250, 1_400]);
    expect(geometry?.points[0].x).toBe(160);
    expect(geometry?.points[2].x).toBe(862);
    expect(points).toEqual(original);
    expect(geometry?.gridlines).toHaveLength(5);
  });

  it('spaces observations by elapsed time rather than assuming a complete daily series', () => {
    const geometry = buildNetAssetsTrendGeometry([
      { timestamp: Date.UTC(2026, 1, 1), equity: 1_000 },
      { timestamp: Date.UTC(2026, 1, 2), equity: 1_100 },
      { timestamp: Date.UTC(2026, 1, 6), equity: 1_200 }
    ]);

    expect(geometry?.points[0].x).toBe(160);
    expect(geometry?.points[1].x).toBeCloseTo(300.4, 4);
    expect(geometry?.points[2].x).toBe(862);
  });

  it('keeps a single observation visible and rejects non-finite or duplicate samples', () => {
    const single = buildNetAssetsTrendGeometry([{ timestamp: 1, equity: 0 }]);
    expect(single?.points).toHaveLength(1);
    expect(single?.points[0].x).toBe(511);
    expect(buildNetAssetsTrendGeometry([
      { timestamp: 1, equity: 100 },
      { timestamp: 2, equity: Number.NaN }
    ])).toBeNull();
    expect(buildNetAssetsTrendGeometry([
      { timestamp: 1, equity: 100 },
      { timestamp: 1, equity: 110 }
    ])).toBeNull();
  });
});
