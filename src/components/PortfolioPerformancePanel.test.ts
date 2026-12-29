import { readAppShellSource } from './appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildMonthlyTrendGeometry, translatePortfolioPerformanceText } from './PortfolioPerformancePanel';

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

describe('Portfolio Performance panel integration', () => {
  it('loads missing historical FX only on demand and keeps the report blocked until exact-date rates arrive', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('fetchTradeNetHistoricalFxRates');
    expect(source).toContain('report.historicalFxRequests');
    expect(source).toContain("'Load missing historical FX rates'");
    expect(source).toContain("'Retry missing historical FX rates'");
    expect(source).toContain('window.setTimeout(resolve, 15_500)');
    expect(source).toContain('fxAbortRef.current?.abort()');
    expect(source).toContain('data-testid="performance-historical-fx"');
  });

  it('passes the selected broker Net Assets history into the performance report builder', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('brokerNetAssetsHistory: state.brokerNetAssetsHistory || []');
    expect(source).toContain('buildPortfolioPerformanceReport(history, historicalFxBatches)');
  });

  it('keeps account-wide performance history visible on every admin Margin desk only', () => {
    const source = readAppShellSource();
    expect(source).toContain('shouldShowPortfolioPerformanceHistory');
    expect(source).toContain('activeDeskView,\n    permissions.isAdmin');
    expect(source).toContain('{showPortfolioPerformanceHistory && (');
    expect(source).toContain('<PortfolioPerformancePanel isAdmin={permissions.isAdmin} />');
    const navigationSource = readFileSync(new URL('../ui/tabNavigation.ts', import.meta.url), 'utf8');
    expect(navigationSource).toContain('return isMarginDeskView(view, isAdmin);');
    const panelSource = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(panelSource).toContain('export function PortfolioPerformancePanel({ isAdmin }: { isAdmin: boolean })');
    expect(panelSource).toContain('{isAdmin && (');
    expect(panelSource).toContain('<PortfolioNetAssetsChart');
    expect(panelSource).toContain('data-testid="performance-valuation-source"');
  });

  it('discloses Modified Dietz approximation, XIRR methodology, and unavailable FX/benchmarks', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('Linked Modified Dietz');
    expect(source).toContain('Annualized XIRR · ACT/365');
    expect(source).toContain('Historical FX converts verified foreign-currency flows into USD using exact same-date rates; valuation observations remain USD-only.');
    expect(source).toContain('Performance methodology in Settings');
    expect(source).toContain('data-testid="performance-period"');
    expect(source).toContain("formatDate(value, 'America/New_York')");
    expect(source).toContain("report.source === 'broker' ? brokerReportDateLabel : dateLabel");
    expect(source).toContain('brokerReportDateLabel(sourceCoverage.brokerObservedAt)');
    expect(source).toContain("report.status === 'provisional'");
    expect(source).toContain('min-w-[480px]');
    expect(source).toContain('data-testid="performance-cumulative-trend"');
    expect(source).toContain('report.monthlySeries?.value.points.slice(-12)');
    expect(source).toContain('buildMonthlyTrendGeometry(monthlyTrendPoints)');
    const chartSource = readFileSync(new URL('./PortfolioNetAssetsChart.tsx', import.meta.url), 'utf8');
    const tooltipSource = readFileSync(new URL('./PortfolioNetAssetsTooltip.tsx', import.meta.url), 'utf8');
    const periodControlsSource = readFileSync(new URL('./PortfolioNetAssetsPeriodControls.tsx', import.meta.url), 'utf8');
    const formattingSource = readFileSync(new URL('./portfolioNetAssetsChartFormatting.ts', import.meta.url), 'utf8');
    expect(chartSource).toContain('data-testid="portfolio-net-assets-trend"');
    expect(periodControlsSource).toContain("period: 'week', title: '1W'");
    expect(periodControlsSource).toContain("period: 'three-years', title: '3Y'");
    expect(periodControlsSource).toContain("period: 'all', title: 'ALL'");
    expect(chartSource).not.toContain('performanceValuations');
    expect(chartSource).not.toContain('fallback');
    expect(source).toContain('observations={history.brokerNetAssetsHistory}');
    expect(chartSource).toContain('savePortfolioPerformancePeriodPreference(next)');
    expect(chartSource).toContain('applicationRuntime.marketData.onNetAssetsPeriodChanged({');
    expect(chartSource).toContain("viewBox={isNarrowViewport ? '0 0 440 212' : '0 0 880 212'}");
    expect(chartSource).toContain('data-testid="net-assets-backfill-status"');
    expect(chartSource).not.toContain('min-w-[620px]');
    expect(chartSource).not.toContain('overflow-x-auto');
    expect(chartSource).toContain("data-valuation-source=\"broker\"");
    expect(chartSource).toContain('data-testid="net-assets-single-observation"');
    expect(chartSource).toMatch(/buildNetAssetsTrendGeometry\(\s*renderedChartInput,[\s\S]*?chartInput\s*\)/);
    expect(chartSource).toContain('data-testid="net-assets-source"');
    expect(chartSource).not.toContain('data-testid="net-assets-fallback-warning"');
    expect(chartSource).toContain('data-testid="net-assets-source-legend"');
    expect(chartSource).toContain('data-testid="net-assets-observation"');
    expect(chartSource).toContain('data-testid="net-assets-crosshair"');
    expect(tooltipSource).toContain('data-testid="net-assets-inspection-tooltip"');
    expect(chartSource).not.toContain('data-testid="net-assets-inspection"');
    expect(tooltipSource).toContain('data-tooltip-side={position.side}');
    expect(tooltipSource).toContain('bottomInset: NET_ASSETS_TOOLTIP_AXIS_INSET');
    expect(tooltipSource).toContain('data-testid="net-assets-tooltip-change-percent"');
    expect(tooltipSource).toContain('formatPercentageChange(percentageChange)');
    expect(tooltipSource).toContain('items-baseline justify-between gap-2 whitespace-nowrap');
    expect(chartSource).not.toContain('observationInspection.absoluteChange');
    expect(chartSource).not.toContain('formatSignedMoney');
    expect(chartSource).toContain('data-testid="net-assets-active-value-label"');
    expect(chartSource).toContain('type: \'pointer-down\'');
    expect(chartSource).toContain('type: \'pointer-up\'');
    expect(chartSource).toContain('retainOnRelease: event.pointerType === \'touch\'');
    expect(chartSource).toContain('onPointerCancel={handleChartPointerCancel}');
    expect(chartSource).toContain('window.cancelAnimationFrame(inspectionFrameRef.current)');
    expect(chartSource).toContain('svg.releasePointerCapture(pointerId)');
    expect(chartSource).toContain('!brokerNetAssetsSnapshots.some(snapshot => snapshot.timestamp === activeTimestamp)');
    expect(chartSource).toContain('inspectNearestNetAssetsObservation(allBrokerTrendInput, activeTimestamp)');
    expect(chartSource).not.toContain('setActiveTimestamp');
    expect(chartSource).toContain('data-testid="net-assets-range-navigator"');
    expect(chartSource).toContain('data-testid="net-assets-missing-observations"');
    expect(chartSource).toContain('data-testid="net-assets-missing-gap"');
    expect(chartSource).toContain('geometry.segments.map');
    expect(chartSource).toContain('navigatorGeometry.segments.map');
    expect(chartSource).toContain('data-testid="net-assets-navigator-svg"');
    expect(chartSource).toContain('downsampleNetAssetsTrendInput');
    expect(chartSource).toContain('findNearestNetAssetsTrendInputIndex');
    expect(chartSource).not.toContain('<polygon');
    expect(chartSource).not.toContain('geometry.points.map(point => (');
    expect(chartSource).toContain('onPointerDown={handleNavigatorPointerDown}');
    expect(periodControlsSource).toContain('aria-label={label(accessibleLabel)}');
    expect(chartSource).toContain('data-testid="net-assets-date-axis"');
    expect(chartSource).toContain('data-testid="net-assets-value-axis"');
    expect(formattingSource).toContain('function formatCompactAxisMoney(value: number, currency: string): string');
    expect(chartSource).toContain('formatCompactAxisMoney(line.value, currency)');
    expect(chartSource).toContain('x={isNarrowViewport ? 76 : 152}');
    expect(chartSource).toContain('x={isNarrowViewport ? tick.x * 0.5 : tick.x}');
    expect(chartSource).toContain('fontSize={isNarrowViewport ? 12 : 11}');
    expect(chartSource).toContain('fill-slate-300');
    expect(chartSource).toContain('data-testid="net-assets-date-tick"');
    expect(formattingSource).toContain('timestamp >= periodBounds.startAt');
    expect(formattingSource).toContain('timestamp <= periodBounds.endAt');
    expect(chartSource).toContain('data-testid="net-assets-selected-range"');
    expect(chartSource).toContain("label('Chart spans available broker observations only.')");
    expect(chartSource).toContain('data-testid="net-assets-observed-range"');
    expect(chartSource).toMatch(/buildNetAssetsTrendGeometry\(\s*renderedChartInput,[\s\S]*?chartInput\s*\)/);
  });

  it('keeps secondary performance breakdowns collapsed by default', () => {
    const source = readFileSync(new URL('./PortfolioPerformancePanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain("import { InfoDisclosure } from './InfoDisclosure'");
    expect(source).toContain("label={label('History readiness')}");
    expect(source).toContain("label={label('Data coverage')}");
    expect(source).toContain("label={label('Cumulative return trend')}");
    expect(source).toContain("label={label('Monthly performance')}");
    expect(source).toContain("label={label('Income and costs')}");
    expect(source).toContain("label={label('Latest period contribution')}");
    expect(source).not.toContain('open={true}');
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
    expect(translatePortfolioPerformanceText('Historical coverage', 'ru')).toBe('Покрытие исторических данных');
    expect(translatePortfolioPerformanceText('Missing reports', 'ru')).toBe('Пропуски отчётов');
    expect(translatePortfolioPerformanceText('Annualized XIRR · ACT/365', 'ru')).toBe('Годовая XIRR · ACT/365');
    expect(translatePortfolioPerformanceText('Cumulative return trend', 'ru')).toBe('Динамика накопленной доходности');
    expect(translatePortfolioPerformanceText('Broker-reported', 'ru')).toBe('По данным брокера');
    expect(translatePortfolioPerformanceText('Broker report', 'ru')).toBe('Отчёт брокера');
    expect(translatePortfolioPerformanceText('Performance unavailable', 'ru')).toBe('Доходность недоступна');
    expect(translatePortfolioPerformanceText('Selected period', 'ru')).toBe('Выбранный период');
    expect(translatePortfolioPerformanceText('1W', 'ru')).toBe('1 нед');
    expect(translatePortfolioPerformanceText('Three years', 'ru')).toBe('Три года');
    expect(translatePortfolioPerformanceText('Custom date range', 'ru')).toBe('Произвольный диапазон дат');
    expect(translatePortfolioPerformanceText('Historical range navigator', 'ru')).toBe('Навигация по истории');
    expect(translatePortfolioPerformanceText('Previous range', 'ru')).toBe('Предыдущий диапазон');
    expect(translatePortfolioPerformanceText('Missing broker reports on expected trading days', 'ru'))
      .toBe('Отсутствуют отчёты брокера за ожидаемые торговые дни');
    expect(translatePortfolioPerformanceText('Line breaks show incomplete report sequences; weekends and exchange holidays are excluded.', 'ru'))
      .toBe('Разрывы линии показывают неполную историю отчётов; выходные и биржевые праздники не учитываются.');
    expect(translatePortfolioPerformanceText('Chart spans available broker observations only.', 'ru')).toBe('График охватывает только даты доступных наблюдений брокера.');
    expect(translatePortfolioPerformanceText('The performance returns cannot mix broker-reported valuations with app-derived fallback estimates. Select a period containing one valuation source only.', 'ru')).toBe('При расчёте доходности нельзя объединять оценки брокера и резервные оценки приложения. Выберите период с одним источником оценки.');
    expect(translatePortfolioPerformanceText('Broker report (plotted)', 'ru')).toBe('Отчёт брокера (на графике)');
    expect(translatePortfolioPerformanceText('App-derived fallback', 'ru')).toBe('Резервная оценка приложения');
    expect(translatePortfolioPerformanceText('Mixed valuation sources', 'ru')).toBe('Смешанные источники оценки');
    expect(translatePortfolioPerformanceText('Monthly cumulative return trend', 'ru')).toBe('Динамика накопленной доходности по месяцам');
    expect(translatePortfolioPerformanceText('Net assets', 'ru')).toBe('Чистые активы');
    expect(translatePortfolioPerformanceText('Week', 'ru')).toBe('Неделя');
    expect(translatePortfolioPerformanceText('Year-to-date', 'ru')).toBe('С начала года');
    expect(translatePortfolioPerformanceText('All time', 'ru')).toBe('За всё время');
    expect(translatePortfolioPerformanceText('Loading older TradeNet broker reports in the background…', 'ru'))
      .toBe('В фоновом режиме загружаются старые отчёты TradeNet по чистым активам…');
    expect(translatePortfolioPerformanceText('Broker observations', 'ru')).toBe('Наблюдения брокера');
    expect(translatePortfolioPerformanceText(
      'One broker observation is available; a trend requires at least two.',
      'ru'
    )).toBe('Доступно одно наблюдение брокера; для отображения динамики требуется не менее двух.');
    expect(translatePortfolioPerformanceText(
      'No broker-reported net assets observations for this period.',
      'ru'
    )).toBe('За выбранный период нет наблюдений по чистым активам, предоставленных брокером.');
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
    expect(source).toContain("'Performance unavailable'");
    expect(source).toContain('data-testid="performance-readiness-blocker"');
  });

});
