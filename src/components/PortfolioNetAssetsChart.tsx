import { useEffect, useState } from 'preact/hooks';
import {
  buildNetAssetsObservedPlotBounds,
  buildNetAssetsPeriodBounds,
  buildNetAssetsTrendGeometry
} from '../domain/portfolioNetAssetsChart';
import {
  getPortfolioPerformancePeriodPreference,
  savePortfolioPerformancePeriodPreference,
  type PortfolioPerformancePeriod,
  type PortfolioPerformancePeriodPreference
} from '../services/storage';
import type { BrokerNetAssetsObservation } from '../types/portfolio';
import { getAppLanguage } from '../services/i18n';
import { getDateTimeFormatter } from '../utils/intlFormatters';
import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { addUiEventListener, emitUiEvent, removeUiEventListener } from '../ui/uiEventBus';

interface PortfolioNetAssetsChartProps {
  observations: readonly BrokerNetAssetsObservation[];
  label: (value: string) => string;
  formatMoney: (value: number, currency: string) => string;
}

const NET_ASSETS_DAY_MS = 86_400_000;

function utcDateInputValue(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function defaultCustomNetAssetsRange(now = Date.now()): Pick<PortfolioPerformancePeriodPreference, 'startDate' | 'endDate'> {
  const endAt = Math.max(0, Math.floor(now));
  return {
    startDate: utcDateInputValue(Math.max(0, endAt - 29 * NET_ASSETS_DAY_MS)),
    endDate: utcDateInputValue(endAt)
  };
}

function formatUtcDate(timestamp: number): string {
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(timestamp));
}

function formatUtcDateAxisTick(timestamp: number, selectedSpanMs: number): string {
  const options = selectedSpanMs < 2 * NET_ASSETS_DAY_MS
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const
    : selectedSpanMs <= 120 * NET_ASSETS_DAY_MS
      ? { month: 'short', day: 'numeric' } as const
      : { month: 'short', year: '2-digit' } as const;
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    ...options,
    timeZone: 'UTC'
  }).format(new Date(timestamp));
}

export function PortfolioNetAssetsChart({
  observations,
  label,
  formatMoney
}: PortfolioNetAssetsChartProps) {
  const [periodPreference, setPeriodPreference] = useState<PortfolioPerformancePeriodPreference>(() => {
    const saved = getPortfolioPerformancePeriodPreference();
    if (saved.period !== 'custom') return saved;
    return { ...defaultCustomNetAssetsRange(), ...saved };
  });
  const [backfillStatus, setBackfillStatus] = useState({ syncing: false, remainingCount: 0 });
  const [isNarrowViewport, setIsNarrowViewport] = useState(false);

  useEffect(() => {
    const statusListener = (event: { detail: { syncing: boolean; remainingCount: number } }) => {
      setBackfillStatus(event.detail);
    };
    const media = window.matchMedia('(max-width: 639px)');
    const updateViewport = () => setIsNarrowViewport(media.matches);
    addUiEventListener('portfolio:net-assets-backfill-status', statusListener);
    media.addEventListener('change', updateViewport);
    updateViewport();
    emitUiEvent('portfolio:net-assets-backfill-status-request');
    return () => {
      removeUiEventListener('portfolio:net-assets-backfill-status', statusListener);
      media.removeEventListener('change', updateViewport);
    };
  }, []);

  const updatePeriodPreference = (next: PortfolioPerformancePeriodPreference) => {
    setPeriodPreference(next);
    savePortfolioPerformancePeriodPreference(next);
    emitUiEvent('portfolio:net-assets-period-changed', {
      period: next.period,
      ...(next.startDate ? { startDate: next.startDate } : {}),
      ...(next.endDate ? { endDate: next.endDate } : {})
    });
  };

  const bounds = buildNetAssetsPeriodBounds(periodPreference);
  const brokerNetAssetsSnapshots = bounds
    ? observations
      .filter(snapshot => snapshot.currency === 'USD' && Number.isFinite(snapshot.netAssets))
      .filter(snapshot => snapshot.timestamp >= bounds.startAt && snapshot.timestamp <= bounds.endAt)
      .slice()
      .sort((a, b) => a.timestamp - b.timestamp)
    : [];
  const currency = 'USD';
  const firstAvailableTimestamp = brokerNetAssetsSnapshots[0]?.timestamp;
  const latestAvailableTimestamp = brokerNetAssetsSnapshots[brokerNetAssetsSnapshots.length - 1]?.timestamp;
  const observedPlotBounds = bounds && firstAvailableTimestamp !== undefined && latestAvailableTimestamp !== undefined
    ? buildNetAssetsObservedPlotBounds(bounds, firstAvailableTimestamp, latestAvailableTimestamp)
    : null;
  const geometry = buildNetAssetsTrendGeometry(brokerNetAssetsSnapshots.map(snapshot => ({
    timestamp: snapshot.timestamp,
    equity: snapshot.netAssets
  })), observedPlotBounds || undefined);
  const brokerObservationCount = brokerNetAssetsSnapshots.length;
  const latest = brokerNetAssetsSnapshots[brokerObservationCount - 1] || null;

  return (
    <section class="mt-4 rounded-xl border border-slate-800 bg-slate-950/40 p-3 sm:p-4" data-testid="portfolio-net-assets-trend">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 class="text-sm font-bold text-slate-100">{label('Net assets')}</h4>
          {latest && currency && (
            <div class="mt-1 text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
              {formatMoney(latest.netAssets, currency)}
              <span class="ml-2 text-[10px] font-medium text-slate-500">{label('As of')} {formatUtcDate(latest.timestamp)}</span>
            </div>
          )}
          {latest && (
            <div class="mt-1 text-[10px] text-slate-400" data-testid="net-assets-source">
              {label('Broker report')}
            </div>
          )}
        </div>
        {brokerObservationCount > 0 && (
          <span class="text-[10px] tabular-nums text-slate-500">
            {label('Broker observations')}: {brokerObservationCount}
          </span>
        )}
      </div>

      {backfillStatus.syncing && (
        <p class="mt-2 text-[10px] text-slate-400" role="status" aria-live="polite" data-testid="net-assets-backfill-status">
          {label('Loading older TradeNet broker reports in the background…')}
          {backfillStatus.remainingCount > 0 && (
            <span class="ml-1 tabular-nums">({backfillStatus.remainingCount} {label('Remaining dates')})</span>
          )}
        </p>
      )}

      {brokerObservationCount > 0 && (
        <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10px]" aria-label={label('Valuation source legend')} data-testid="net-assets-source-legend">
          <span class="text-emerald-300">{label('Broker report (plotted)')}: {brokerObservationCount}</span>
        </div>
      )}

      <div class="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={label('Net assets period')} data-testid="net-assets-period-controls">
        {([
          ['week', 'Week'],
          ['month', 'Month'],
          ['ytd', 'Year-to-date'],
          ['year', 'Past year'],
          ['all', 'All time'],
          ['custom', 'Period selection']
        ] as Array<[PortfolioPerformancePeriod, string]>).map(([period, title]) => (
          <button
            type="button"
            key={period}
            aria-pressed={periodPreference.period === period}
            class={periodPreference.period === period
              ? 'rounded-md border border-emerald-400 bg-emerald-500 px-3 py-2 text-xs font-semibold text-white shadow-sm'
              : 'rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:border-slate-500'}
            onClick={() => updatePeriodPreference(
              period === 'custom'
                ? { ...defaultCustomNetAssetsRange(), ...periodPreference, period }
                : { ...periodPreference, period }
            )}
          >
            {label(title)}
          </button>
        ))}
      </div>

      {periodPreference.period === 'custom' && (
        <div class="mt-3 grid grid-cols-1 gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3 sm:grid-cols-2">
          <label class="flex flex-col gap-1 text-[10px] font-medium text-slate-400">
            {label('Start date')}
            <input
              type="date"
              value={periodPreference.startDate || ''}
              {...nonAuthFieldProps}
              class="min-h-9 rounded-md border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100"
              onChange={event => updatePeriodPreference({
                ...periodPreference,
                period: 'custom',
                startDate: event.currentTarget.value
              })}
            />
          </label>
          <label class="flex flex-col gap-1 text-[10px] font-medium text-slate-400">
            {label('End date')}
            <input
              type="date"
              value={periodPreference.endDate || ''}
              {...nonAuthFieldProps}
              class="min-h-9 rounded-md border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100"
              onChange={event => updatePeriodPreference({
                ...periodPreference,
                period: 'custom',
                endDate: event.currentTarget.value
              })}
            />
          </label>
        </div>
      )}

      {!bounds ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Select a valid date range.')}
        </p>
      ) : brokerNetAssetsSnapshots.length === 0 ? (
        <p class="mt-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-400" role="status">
          {label('No broker-reported net assets observations for this period.')}
        </p>
      ) : !geometry ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Net assets history contains invalid or duplicate observations.')}
        </p>
      ) : (
        <>
          <div class="mt-3 min-w-0" role="region" aria-label={label('Net assets')}>
            <svg
              class="block h-52 min-w-0 w-full text-fuchsia-300"
              viewBox={isNarrowViewport ? '0 0 440 212' : '0 0 880 212'}
              role="img"
              aria-label={label('Net assets')}
              data-testid="portfolio-net-assets-svg"
            >
              <title>{label('Net assets')}</title>
              <g transform={isNarrowViewport ? 'scale(0.5 1)' : undefined}>
              {geometry.gridlines.map((line, index) => (
                <g key={index}>
                  <line x1="160" x2="862" y1={line.y} y2={line.y} stroke="currentColor" strokeDasharray="3 5" class="text-slate-800" />
                  <text x="152" y={line.y + 3.5} textAnchor="end" class="fill-slate-500" fontSize="10">
                    {formatMoney(line.value, currency)}
                  </text>
                </g>
              ))}
              {geometry.points.length > 1 && (
                <>
                  <polygon
                    points={geometry.points.map(point => point.x + ',' + point.y).join(' ') + ' ' +
                      geometry.points[geometry.points.length - 1].x + ',178 ' +
                      geometry.points[0].x + ',178'}
                    fill="currentColor"
                    opacity="0.09"
                  />
                  <polyline
                    points={geometry.points.map(point => point.x + ',' + point.y).join(' ')}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </>
              )}
              {geometry.points.map(point => (
                <circle
                  key={point.timestamp}
                  cx={point.x}
                  cy={point.y}
                  r="3.5"
                  fill="currentColor"
                  class="text-emerald-300"
                  data-testid="net-assets-observation"
                  data-valuation-source="broker"
                >
                  <title>{formatUtcDate(point.timestamp)} · {formatMoney(point.equity, currency)} · {label('Broker report')}</title>
                </circle>
              ))}
              <g
                aria-label={label('Net assets date axis')}
                data-testid="net-assets-date-axis"
              >
                {geometry.dateAxisTicks.map((tick, index) => (
                  <g key={tick.timestamp} data-testid="net-assets-date-tick">
                    <line
                      x1={tick.x}
                      x2={tick.x}
                      y1="178"
                      y2="183"
                      stroke="currentColor"
                      class="text-slate-500"
                    />
                    <text
                      x={tick.x}
                      y="199"
                      textAnchor={index === 0 ? 'start' : index === geometry.dateAxisTicks.length - 1 ? 'end' : 'middle'}
                      class="fill-slate-500"
                      fontSize="10"
                    >
                      {formatUtcDateAxisTick(tick.timestamp, (observedPlotBounds?.endAt ?? tick.timestamp) - (observedPlotBounds?.startAt ?? tick.timestamp))}
                    </text>
                    <title>{formatUtcDate(tick.timestamp)}</title>
                  </g>
                ))}
              </g>
              </g>
            </svg>
          </div>
          {brokerObservationCount > 0 && (
            <div class="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500" data-testid="net-assets-observed-range">
              <span class="space-y-0.5">
                <span class="block">
                  {label('Available data')}: {formatUtcDate(brokerNetAssetsSnapshots[0].timestamp)} – {formatUtcDate(latest?.timestamp ?? brokerNetAssetsSnapshots[0].timestamp)}
                </span>
                {periodPreference.period !== 'all' && bounds && (
                  <span class="block text-slate-500" data-testid="net-assets-selected-range">
                    {label('Selected period')}: {formatUtcDate(bounds.startAt)} – {formatUtcDate(bounds.endAt)}
                  </span>
                )}
                <span class="block text-slate-500">{label('Chart spans available broker observations only.')}</span>
              </span>
              {brokerObservationCount > 1 && (
                <span class="font-mono tabular-nums text-slate-300">
                  {formatMoney(brokerNetAssetsSnapshots[0].netAssets, currency)} → {formatMoney(latest?.netAssets ?? brokerNetAssetsSnapshots[0].netAssets, currency)}
                </span>
              )}
            </div>
          )}
          {brokerObservationCount === 1 && (
            <p class="mt-2 text-[10px] text-slate-500" role="status" data-testid="net-assets-single-observation">
              {label('One broker observation is available; a trend requires at least two.')}
            </p>
          )}
        </>
      )}
    </section>
  );
}
