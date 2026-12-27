import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  NET_ASSETS_DAY_MS,
  NET_ASSETS_PLOT_LEFT,
  NET_ASSETS_PLOT_RIGHT,
  NET_ASSETS_TOOLTIP_AXIS_INSET,
  defaultCustomNetAssetsRange,
  formatCompactAxisMoney,
  formatPercentageChange,
  formatUtcDate,
  formatUtcDateAxisTick,
  mapTimestampToNavigatorX,
  positionNetAssetsChartTooltip,
  rangeForPreference,
  utcDateInputValue
} from './portfolioNetAssetsChartFormatting';
import { NET_ASSETS_PERIOD_CONTROL_OPTIONS } from './PortfolioNetAssetsPeriodControls';

describe('Portfolio Net Assets chart formatting', () => {
  it('discloses the broker report cutoff beside the available observation range', () => {
    const detailsSource = readFileSync(new URL('./netAssetsChart/PortfolioNetAssetsChartDetails.tsx', import.meta.url), 'utf8');
    expect(detailsSource).toContain("label('Broker reports use the 23:59 New York cutoff; weekends and U.S. market holidays are skipped.')");
    expect(detailsSource).toContain('data-testid="net-assets-report-cutoff-note"');
    expect(detailsSource).toContain('formatUtcDate(bounds.startAt)');
    expect(detailsSource).toContain('formatUtcDate(bounds.endAt)');
  });

  it('keeps historical coverage and range navigation collapsed until requested', () => {
    const detailsSource = readFileSync(new URL('./netAssetsChart/PortfolioNetAssetsChartDetails.tsx', import.meta.url), 'utf8');
    expect(detailsSource).toContain("import { InfoDisclosure } from '../InfoDisclosure'");
    expect(detailsSource).toContain("label('Historical coverage')");
    expect(detailsSource).toContain('<InfoDisclosure label={label(\'Historical range navigator\')}');
    expect(detailsSource).toContain('data-testid="net-assets-range-navigator"');
    expect(detailsSource).toContain('data-testid="net-assets-observed-range"');
    expect(detailsSource).not.toContain('open={true}');
  });

  it('uses UTC date-only input values and a stable 30-day custom range', () => {
    const now = Date.UTC(2026, 11, 24, 19, 30);
    expect(utcDateInputValue(now)).toBe('2026-12-24');
    expect(defaultCustomNetAssetsRange(now)).toEqual({
      startDate: '2026-11-25',
      endDate: '2026-12-24'
    });
  });

  it('formats UTC dates, axis ticks, compact money, and signed percentages', () => {
    const timestamp = Date.UTC(2026, 11, 24, 12);
    expect(formatUtcDate(timestamp)).toContain('2026');
    expect(formatUtcDateAxisTick(timestamp, NET_ASSETS_DAY_MS)).not.toBe('');
    expect(formatCompactAxisMoney(125_000, 'USD')).not.toBe('');
    expect(formatPercentageChange(1.236)).toMatch(/^\+?1[.,]24%$/);
    expect(formatPercentageChange(-2.5)).toMatch(/^-2[.,]5%$/);
    expect(formatPercentageChange(null)).toBe('—');
    expect(formatPercentageChange(Number.NaN)).toBe('—');
  });

  it('maps timestamps over the navigator plot and clamps period bounds to observations', () => {
    const startAt = Date.UTC(2026, 0, 1);
    const endAt = Date.UTC(2026, 0, 11);
    const bounds = { startAt, endAt };
    expect(mapTimestampToNavigatorX(startAt, bounds)).toBe(NET_ASSETS_PLOT_LEFT);
    expect(mapTimestampToNavigatorX(endAt, bounds)).toBe(NET_ASSETS_PLOT_RIGHT);
    expect(mapTimestampToNavigatorX(startAt + 5 * NET_ASSETS_DAY_MS, bounds))
      .toBe((NET_ASSETS_PLOT_LEFT + NET_ASSETS_PLOT_RIGHT) / 2);
    expect(mapTimestampToNavigatorX(startAt, { startAt, endAt: startAt }))
      .toBe((NET_ASSETS_PLOT_LEFT + NET_ASSETS_PLOT_RIGHT) / 2);

    expect(rangeForPreference({ period: 'all' }, [
      { timestamp: startAt + NET_ASSETS_DAY_MS },
      { timestamp: endAt - NET_ASSETS_DAY_MS }
    ])).toEqual({
      startAt: startAt + NET_ASSETS_DAY_MS,
      endAt: endAt - NET_ASSETS_DAY_MS
    });
    expect(rangeForPreference({ period: 'all' }, [])).toBeNull();
  });

  it('clamps a rolling weekly chart to the actual reports inside the selected week', () => {
    const now = Date.UTC(2026, 11, 25);
    const observations = [
      { timestamp: Date.UTC(2026, 11, 24) },
      { timestamp: Date.UTC(2026, 11, 21) },
      { timestamp: Date.UTC(2026, 11, 17) },
      { timestamp: Date.UTC(2026, 11, 25, 0, 1) }
    ];

    expect(rangeForPreference({ period: 'week' }, observations, now)).toEqual({
      startAt: Date.UTC(2026, 11, 21),
      endAt: Date.UTC(2026, 11, 24)
    });
    expect(rangeForPreference({ period: 'week' }, [
      { timestamp: Date.UTC(2026, 11, 17) },
      { timestamp: Date.UTC(2026, 11, 25, 0, 1) }
    ], now)).toBeNull();
  });

  it('keeps tooltip placement inside the chart and above the reserved date axis', () => {
    const position = positionNetAssetsChartTooltip({
      containerWidth: 320,
      containerHeight: 212,
      anchorX: 160,
      anchorY: 190,
      pointX: 160,
      pointY: 170,
      tooltipWidth: 180,
      tooltipHeight: 112,
      bottomInset: NET_ASSETS_TOOLTIP_AXIS_INSET
    });
    expect(position.left).toBeGreaterThanOrEqual(8);
    expect(position.top).toBeGreaterThanOrEqual(8);
    expect(position.top + 112).toBeLessThanOrEqual(212 - 8 - NET_ASSETS_TOOLTIP_AXIS_INSET);
  });
});

describe('Portfolio Net Assets tooltip placement', () => {
  it('keeps tooltip placement inside the chart at all four edges', () => {
    const edges = [
      { anchorX: 4, anchorY: 4, pointX: 4, pointY: 4, expectedSide: 'right' as const },
      { anchorX: 296, anchorY: 4, pointX: 296, pointY: 4, expectedSide: 'left' as const },
      { anchorX: 4, anchorY: 196, pointX: 4, pointY: 196, expectedSide: 'right' as const },
      { anchorX: 296, anchorY: 196, pointX: 296, pointY: 196, expectedSide: 'left' as const }
    ];
    for (const edge of edges) {
      const position = positionNetAssetsChartTooltip({
        containerWidth: 300,
        containerHeight: 200,
        tooltipWidth: 180,
        tooltipHeight: 82,
        ...edge
      });
      expect(position.side).toBe(edge.expectedSide);
      expect(position.left).toBeGreaterThanOrEqual(8);
      expect(position.top).toBeGreaterThanOrEqual(8);
      expect(position.left + 180).toBeLessThanOrEqual(292);
      expect(position.top + 82).toBeLessThanOrEqual(192);
    }
  });

  it('shrinks tooltip bounds for a narrow surface when the tooltip exceeds the chart', () => {
    const position = positionNetAssetsChartTooltip({
      containerWidth: 150,
      containerHeight: 90,
      anchorX: 75,
      anchorY: 45,
      pointX: 75,
      pointY: 45,
      tooltipWidth: 260,
      tooltipHeight: 140,
      padding: 6
    });
    expect(position.left).toBe(6);
    expect(position.top).toBe(6);
  });
});

describe('Portfolio Net Assets period controls', () => {
  it('retains all existing presets and their display labels', () => {
    expect(NET_ASSETS_PERIOD_CONTROL_OPTIONS).toEqual([
      { period: 'week', title: '1W', accessibleLabel: 'One week' },
      { period: 'month', title: '1M', accessibleLabel: 'One month' },
      { period: 'quarter', title: '3M', accessibleLabel: 'Three months' },
      { period: 'half-year', title: '6M', accessibleLabel: 'Six months' },
      { period: 'ytd', title: 'YTD', accessibleLabel: 'Year to date' },
      { period: 'year', title: '1Y', accessibleLabel: 'One year' },
      { period: 'three-years', title: '3Y', accessibleLabel: 'Three years' },
      { period: 'all', title: 'ALL', accessibleLabel: 'All available history' }
    ]);
  });

  it('keeps accessible selected-state buttons and the original custom date inputs', () => {
    const source = readFileSync(new URL('./PortfolioNetAssetsPeriodControls.tsx', import.meta.url), 'utf8');
    expect(source).toContain('aria-pressed={periodPreference.period === period}');
    expect(source).toContain('aria-label={label(\'Custom date range\')}');
    expect(source).toContain('data-testid="net-assets-period-controls"');
    expect(source.match(/type="date"/g)).toHaveLength(2);
    expect(source).toContain('nonAuthFieldProps');
    expect(source).toContain('onPreferenceChange({');
  });
});

describe('Portfolio Net Assets tooltip component', () => {
  it('keeps the cursor tooltip markup, inline percentage change, and axis clearance', () => {
    const source = readFileSync(new URL('./PortfolioNetAssetsTooltip.tsx', import.meta.url), 'utf8');
    expect(source).toContain('data-testid="net-assets-inspection-tooltip"');
    expect(source).toContain('data-tooltip-side={position.side}');
    expect(source).toContain('items-baseline justify-between gap-2 whitespace-nowrap');
    expect(source).toContain('data-testid="net-assets-tooltip-change-percent"');
    expect(source).toContain('formatPercentageChange(percentageChange)');
    expect(source).toContain('bottomInset: NET_ASSETS_TOOLTIP_AXIS_INSET');
  });
});
