import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildMonthlyTrendGeometry, buildNetAssetsPeriodBounds, buildNetAssetsTrendGeometry, translatePortfolioPerformanceText } from './PortfolioPerformancePanel';

describe('monthly performance trend geometry', () => {
  it('uses the supplied cumulative-return observations and includes a zero baseline', () => {
    const geometry = buildMonthlyTrendGeometry([
      { period: 'Jan 2026', cumulativeReturn: -0.08 },
      { period: 'Feb 2026', cumulativeReturn: 0.02 },
      { period: 'Mar 2026', cumulativeReturn: 0.11 }
    ]);

    expect(geometry).not.toBeNull();
    expect(geometry?.points).toHaveLength(3);
    expect(geometry?.points[0].x).toBe(20);
    expect(geometry?.points[2].x).toBe(620);
    expect(geometry?.zeroY).toBeGreaterThan(10);
    expect(geometry?.zeroY).toBeLessThan(92);
    expect(geometry?.points[0].y).toBeGreaterThan(geometry?.zeroY ?? 0);
    expect(geometry?.points[2].y).toBeLessThan(geometry?.zeroY ?? 0);
  });

  it('suppresses the chart for fewer than two points or non-finite returns', () => {
    expect(buildMonthlyTrendGeometry([{ period: 'Jan 2026', cumulativeReturn: 0.1 }])).toBeNull();
    expect(buildMonthlyTrendGeometry([
      { period: 'Jan 2026', cumulativeReturn: 0.1 },
      { period: 'Feb 2026', cumulativeReturn: Number.NaN }
    ])).toBeNull();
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

describe('Portfolio Performance panel integration', () => {
  it('keeps the performance panel restricted to the administrator combined desk', () => {
    const source = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect(source).toContain("permissions.isAdmin && activeDeskView === 'COMBINED'");
    expect(source).toContain('<PortfolioPerformancePanel />');
  });

  it('discloses Modified Dietz approximation, XIRR methodology, and unavailable FX/benchmarks', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('Linked Modified Dietz');
    expect(source).toContain('Annualized XIRR · ACT/365');
    expect(source).toContain('Historical FX and benchmark comparison are not enabled.');
    expect(source).toContain('Performance methodology in Settings');
    expect(source).toContain('data-testid="performance-period"');
    expect(source).toContain("report.status === 'provisional'");
    expect(source).toContain('min-w-[480px]');
    expect(source).toContain('data-testid="performance-cumulative-trend"');
    expect(source).toContain('report.monthlySeries?.value.points.slice(-12)');
    expect(source).toContain('buildMonthlyTrendGeometry(monthlyTrendPoints)');
    expect(source).toContain('data-testid="portfolio-net-assets-trend"');
    expect(source).toContain('buildNetAssetsTrendGeometry(netAssetsSnapshots.map');
    expect(source).toContain('savePortfolioPerformancePeriodPreference(next)');
  });

  it('uses responsive numeric KPI cards and anchors the first monthly breakdown column', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('grid grid-cols-2 gap-2 lg:grid-cols-4');
    expect(source).toContain('tabular-nums');
    expect(source).toContain('sticky left-0 z-10 bg-slate-950/95');
  });

  it('does not expose a benchmark number or imply exact subperiod TWR', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain('S&P 500');
    expect(source).not.toContain('Exact TWR');
  });
  it('localizes performance copy inside the lazy panel chunk', () => {
    expect(translatePortfolioPerformanceText('Portfolio performance', 'ru')).toBe('Доходность портфеля');
    expect(translatePortfolioPerformanceText('History collecting', 'ru')).toBe('Сбор истории');
    expect(translatePortfolioPerformanceText('Annualized XIRR · ACT/365', 'ru')).toBe('Годовая XIRR · ACT/365');
    expect(translatePortfolioPerformanceText('Cumulative return trend', 'ru')).toBe('Динамика накопленной доходности');
    expect(translatePortfolioPerformanceText('Monthly cumulative return trend', 'ru')).toBe('Динамика накопленной доходности по месяцам');
    expect(translatePortfolioPerformanceText('Net assets', 'ru')).toBe('Чистые активы');
    expect(translatePortfolioPerformanceText('Year-to-date', 'ru')).toBe('С начала года');
    expect(translatePortfolioPerformanceText(
      'A broker income/cost row ambiguously matches multiple manual Cash Activity postings; the summary is withheld until the records are reviewed.',
      'ru'
    )).not.toContain('A broker income/cost row');
    expect(translatePortfolioPerformanceText(
      'A broker income/cost row conflicts with the category or event type of a matching manual Cash Activity posting.',
      'ru'
    )).not.toContain('A broker income/cost row');
    expect(translatePortfolioPerformanceText(
      "A broker income/cost row has the opposite signed movement from a matching manual Cash Activity posting; the summary is withheld until the records are reviewed.",
      'ru'
    )).not.toBe("A broker income/cost row has the opposite signed movement from a matching manual Cash Activity posting; the summary is withheld until the records are reviewed.");
    expect(translatePortfolioPerformanceText(
      'The same stable broker cashflow ID contains conflicting facts; income and costs are unavailable until its revision is reconciled.',
      'ru'
    )).not.toContain('The same stable broker cashflow ID');
    expect(translatePortfolioPerformanceText('An income or cost cashflow has an invalid amount.', 'ru'))
      .not.toBe('An income or cost cashflow has an invalid amount.');
    expect(translatePortfolioPerformanceText(
      "A cash transfer or balance adjustment is missing a valid amount; performance is unavailable until its source evidence is repaired.",
      'ru'
    )).not.toBe("A cash transfer or balance adjustment is missing a valid amount; performance is unavailable until its source evidence is repaired.");
    expect(translatePortfolioPerformanceText('Portfolio performance', 'en')).toBe('Portfolio performance');
  });

  it('renders the explicit source coverage evidence exposed by the report', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('data-testid="performance-source-coverage"');
    expect(source).toContain("sourceCoverage.brokerObservedAt");
    expect(source).toContain("sourceCoverage.brokerObservedAt");
    expect(source).toContain("sourceCoverage.brokerReceivedAt");
    expect(source).toContain("Receipt time does not establish market observation freshness.");
    expect(translatePortfolioPerformanceText('Data coverage', 'ru')).toBe('Покрытие данных');
  });

  it('shows stored history readiness while keeping unavailable return figures suppressed', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('data-testid="performance-history-readiness"');
    expect(source).toContain('report.historyReadiness.storedObservations');
    expect(source).toContain('report.historyReadiness.completeCashflowBaselinePresent');
    expect(source).toContain("report.status === 'unavailable'");
  });

});
