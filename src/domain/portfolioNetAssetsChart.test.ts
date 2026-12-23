import { describe, expect, it } from 'vitest';
import {
  buildNetAssetsObservedPlotBounds,
  buildNetAssetsPeriodBounds,
  buildNetAssetsTrendGeometry
} from './portfolioNetAssetsChart';

describe('Net Assets period bounds', () => {
  const now = Date.UTC(2026, 11, 22, 12);

  it('resolves Month as a rolling 30-day window and Year-to-date to the UTC calendar start', () => {
    expect(buildNetAssetsPeriodBounds({ period: 'month' }, now)).toEqual({
      startAt: now - 30 * 86_400_000,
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

  it('uses a rolling 365-day window for Past year and validates inclusive custom dates', () => {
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

  it('anchors observations and date ticks to the selected period rather than stretching available data', () => {
    const startAt = Date.UTC(2025, 11, 22);
    const endAt = Date.UTC(2026, 11, 22);
    const geometry = buildNetAssetsTrendGeometry([
      { timestamp: Date.UTC(2026, 10, 16), equity: 7_536.54 },
      { timestamp: endAt, equity: 8_139.89 }
    ], { startAt, endAt });

    expect(geometry?.points[0].x).toBeGreaterThan(790);
    expect(geometry?.points[1].x).toBe(862);
    expect(geometry?.dateAxisTicks).toHaveLength(5);
    expect(geometry?.dateAxisTicks[0]).toEqual({ timestamp: startAt, x: 160 });
    expect(geometry?.dateAxisTicks[4]).toEqual({ timestamp: endAt, x: 862 });
  });


  it('clamps the plotted range to actual broker observation coverage', () => {
    const selected = {
      startAt: Date.UTC(2026, 0, 1),
      endAt: Date.UTC(2026, 11, 31, 23, 59, 59, 999)
    };
    const first = Date.UTC(2026, 10, 16);
    const latest = Date.UTC(2026, 11, 22);
    const observed = buildNetAssetsObservedPlotBounds(selected, first, latest);
    expect(observed).toEqual({ startAt: first, endAt: latest });
    const geometry = buildNetAssetsTrendGeometry([
      { timestamp: first, equity: 7_536.54 },
      { timestamp: latest, equity: 8_139.89 }
    ], observed || undefined);
    expect(geometry?.points.map(point => point.x)).toEqual([160, 862]);
    expect(geometry?.dateAxisTicks[0].timestamp).toBe(first);
    expect(geometry?.dateAxisTicks[4].timestamp).toBe(latest);
  });

  it('rejects invalid or disjoint observation coverage bounds', () => {
    expect(buildNetAssetsObservedPlotBounds({ startAt: 100, endAt: 200 }, 0, 200)).toBeNull();
    expect(buildNetAssetsObservedPlotBounds({ startAt: 100, endAt: 200 }, 150, 149)).toBeNull();
    expect(buildNetAssetsObservedPlotBounds({ startAt: 100, endAt: 200 }, 201, 300)).toBeNull();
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
