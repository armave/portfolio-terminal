import { describe, expect, it } from 'vitest';
import {
  buildNetAssetsObservedPlotBounds,
  buildNetAssetsPeriodBounds,
  buildNetAssetsTrendGeometry,
  downsampleNetAssetsTrendInput,
  findNearestNetAssetsTrendInputIndex,
  inspectNearestNetAssetsObservation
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

  it('resolves rolling quarter, half-year, one-year and three-year ranges', () => {
    expect(buildNetAssetsPeriodBounds({ period: 'quarter' }, now)).toEqual({
      startAt: now - 90 * 86_400_000,
      endAt: now
    });
    expect(buildNetAssetsPeriodBounds({ period: 'half-year' }, now)).toEqual({
      startAt: now - 180 * 86_400_000,
      endAt: now
    });
    expect(buildNetAssetsPeriodBounds({ period: 'year' }, now)).toEqual({
      startAt: now - 365 * 86_400_000,
      endAt: now
    });
    expect(buildNetAssetsPeriodBounds({ period: 'three-years' }, now)).toEqual({
      startAt: now - 1_095 * 86_400_000,
      endAt: now
    });
  });

  it('validates inclusive custom dates', () => {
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

describe('Net Assets rendering helpers', () => {
  it('downsamples dense histories while preserving endpoints and each bucket extreme', () => {
    const input = Array.from({ length: 1_000 }, (_, index) => ({
      timestamp: Date.UTC(2024, 0, 1) + index * 86_400_000,
      equity: index === 427 ? 15_000 : index === 428 ? -2_000 : 8_000 + (index % 17)
    }));
    const original = input.slice();
    const sampled = downsampleNetAssetsTrendInput(input, 100);

    expect(sampled.length).toBeLessThanOrEqual(100);
    expect(sampled[0]).toEqual(input[0]);
    expect(sampled[sampled.length - 1]).toEqual(input[input.length - 1]);
    expect(sampled.some(point => point.equity === 15_000)).toBe(true);
    expect(sampled.some(point => point.equity === -2_000)).toBe(true);
    expect(input).toEqual(original);
  });

  it('returns a copy for short series and a safe minimum for invalid render budgets', () => {
    const input = [
      { timestamp: 1, equity: 100 },
      { timestamp: 2, equity: 120 }
    ];
    const sampled = downsampleNetAssetsTrendInput(input, 1);
    expect(sampled).toEqual(input);
    expect(sampled).not.toBe(input);
  });

  it('preserves actual observations on both sides of missing trading-day gaps when downsampling', () => {
    const dates = [
      '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-07',
      '2026-12-08', '2026-12-10', '2026-12-11', '2026-12-14',
      '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18',
      '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-28'
    ];
    const input = dates.map((date, index) => ({
      timestamp: Date.parse(date + 'T00:00:00.000Z'),
      equity: 1_000 + index
    }));
    const sampled = downsampleNetAssetsTrendInput(input, 4);
    const sampledDates = new Set(sampled.map(point => new Date(point.timestamp).toISOString().slice(0, 10)));

    expect(sampledDates.has('2026-12-03')).toBe(true);
    expect(sampledDates.has('2026-12-07')).toBe(true);
    expect(sampledDates.has('2026-12-08')).toBe(true);
    expect(sampledDates.has('2026-12-10')).toBe(true);
    expect(sampledDates.has('2026-12-01')).toBe(true);
    expect(sampledDates.has('2026-12-28')).toBe(true);
  });

  it('finds the nearest actual observation without interpolation', () => {
    const input = [
      { timestamp: 10, equity: 100 },
      { timestamp: 20, equity: 200 },
      { timestamp: 40, equity: 400 }
    ];
    expect(findNearestNetAssetsTrendInputIndex(input, 14)).toBe(0);
    expect(findNearestNetAssetsTrendInputIndex(input, 16)).toBe(1);
    expect(findNearestNetAssetsTrendInputIndex(input, 30)).toBe(1);
    expect(findNearestNetAssetsTrendInputIndex(input, 100)).toBe(2);
    expect(findNearestNetAssetsTrendInputIndex([], 10)).toBe(-1);
  });

  it('uses the immediately preceding actual report, even when it is outside the selected range', () => {
    const history = [
      { timestamp: 10, equity: 100 },
      { timestamp: 20, equity: 125 },
      { timestamp: 30, equity: 150 }
    ];
    expect(inspectNearestNetAssetsObservation(history, 20)).toEqual({
      observation: history[1],
      previousObservation: history[0],
      absoluteChange: 25,
      percentageChange: 25
    });
  });

  it('keeps first-report, missing, invalid and zero-denominator values unavailable rather than zero', () => {
    const history = [
      { timestamp: 10, equity: 0 },
      { timestamp: 20, equity: 15 },
      { timestamp: 30, equity: Number.NaN },
      { timestamp: 40, equity: 30 }
    ];
    expect(inspectNearestNetAssetsObservation(history, 10)).toEqual({
      observation: history[0],
      previousObservation: null,
      absoluteChange: null,
      percentageChange: null
    });
    expect(inspectNearestNetAssetsObservation(history, 20)).toEqual({
      observation: history[1],
      previousObservation: history[0],
      absoluteChange: 15,
      percentageChange: null
    });
    expect(inspectNearestNetAssetsObservation(history, 40)).toEqual({
      observation: history[3],
      previousObservation: history[2],
      absoluteChange: null,
      percentageChange: null
    });
    expect(inspectNearestNetAssetsObservation([{ timestamp: 1, equity: Number.POSITIVE_INFINITY }], 1)).toBeNull();
    expect(inspectNearestNetAssetsObservation([], 1)).toBeNull();
  });

  it('rejects duplicate observation timestamps instead of choosing ambiguous source data', () => {
    expect(inspectNearestNetAssetsObservation([
      { timestamp: 10, equity: 100 },
      { timestamp: 10, equity: 105 }
    ], 10)).toBeNull();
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
    expect(buildNetAssetsTrendGeometry(points, undefined, 6)?.dateAxisTicks).toHaveLength(6);
    expect(buildNetAssetsTrendGeometry(points, undefined, 3)?.dateAxisTicks).toHaveLength(3);
  });

  it('breaks the plotted line only for missing US-equity trading reports', () => {
    const monday = Date.UTC(2026, 11, 21);
    const tuesday = Date.UTC(2026, 11, 22);
    const wednesday = Date.UTC(2026, 11, 23);
    const missingTuesday = buildNetAssetsTrendGeometry([
      { timestamp: monday, equity: 1_000 },
      { timestamp: wednesday, equity: 1_200 }
    ]);
    expect(missingTuesday?.gaps).toEqual([{
      previousObservationAt: monday,
      nextObservationAt: wednesday,
      startAt: tuesday,
      endAt: tuesday,
      startX: expect.any(Number),
      endX: expect.any(Number),
      missingTradingDays: 1
    }]);
    expect(missingTuesday?.segments.map(segment => segment.length)).toEqual([1, 1]);

    const friday = Date.UTC(2026, 11, 18);
    const followingMonday = Date.UTC(2026, 11, 21);
    const weekendOnly = buildNetAssetsTrendGeometry([
      { timestamp: friday, equity: 1_000 },
      { timestamp: followingMonday, equity: 1_100 }
    ]);
    expect(weekendOnly?.gaps).toEqual([]);
    expect(weekendOnly?.segments.map(segment => segment.length)).toEqual([2]);

    const christmasEve = Date.UTC(2026, 11, 24);
    const followingMondayAfterHoliday = Date.UTC(2026, 11, 28);
    const holidayOnly = buildNetAssetsTrendGeometry([
      { timestamp: christmasEve, equity: 1_000 },
      { timestamp: followingMondayAfterHoliday, equity: 1_100 }
    ]);
    expect(holidayOnly?.gaps).toEqual([]);
    expect(holidayOnly?.segments.map(segment => segment.length)).toEqual([2]);
  });

  it('detects gaps from original observations even when the displayed line is downsampled', () => {
    const input = [
      { timestamp: Date.UTC(2026, 11, 21), equity: 1_000 },
      { timestamp: Date.UTC(2026, 11, 23), equity: 1_200 },
      { timestamp: Date.UTC(2026, 11, 24), equity: 1_250 }
    ];
    const geometry = buildNetAssetsTrendGeometry(
      downsampleNetAssetsTrendInput(input, 10),
      undefined,
      5,
      input
    );
    expect(geometry?.gaps).toHaveLength(1);
    expect(geometry?.gaps[0].missingTradingDays).toBe(1);
    expect(geometry?.segments.map(segment => segment.length)).toEqual([1, 2]);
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
