import { useState } from 'preact/hooks';
import { isPortfolioPerformanceValuationSnapshot } from '../domain/portfolioPerformanceCapture';
import {
  buildNetAssetsPeriodBounds,
  buildNetAssetsTrendGeometry,
  selectBrokerNetAssetsSnapshots
} from '../domain/portfolioNetAssetsChart';
import {
  getPortfolioPerformancePeriodPreference,
  savePortfolioPerformancePeriodPreference,
  type PortfolioPerformancePeriod,
  type PortfolioPerformancePeriodPreference
} from '../services/storage';
import type { PortfolioPerformanceValuationSnapshot } from '../types/portfolio';
import { getAppLanguage } from '../services/i18n';
import { getDateTimeFormatter } from '../utils/intlFormatters';
import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';

interface PortfolioNetAssetsChartProps {
  snapshots: readonly PortfolioPerformanceValuationSnapshot[];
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

export function PortfolioNetAssetsChart({
  snapshots,
  label,
  formatMoney
}: PortfolioNetAssetsChartProps) {
  const [periodPreference, setPeriodPreference] = useState<PortfolioPerformancePeriodPreference>(() => {
    const saved = getPortfolioPerformancePeriodPreference();
    if (saved.period !== 'custom') return saved;
    return { ...defaultCustomNetAssetsRange(), ...saved };
  });
  const updatePeriodPreference = (next: PortfolioPerformancePeriodPreference) => {
    setPeriodPreference(next);
    savePortfolioPerformancePeriodPreference(next);
  };

  const bounds = buildNetAssetsPeriodBounds(periodPreference);
  const netAssetsSnapshots = bounds
    ? snapshots
      .filter(isPortfolioPerformanceValuationSnapshot)
      .filter(snapshot => snapshot.timestamp >= bounds.startAt && snapshot.timestamp <= bounds.endAt)
      .slice()
      .sort((a, b) => a.timestamp - b.timestamp)
    : [];
  const brokerNetAssetsSnapshots = selectBrokerNetAssetsSnapshots(netAssetsSnapshots);
  const currencies = [...new Set(brokerNetAssetsSnapshots.map(snapshot => snapshot.currency))];
  const currency = currencies.length === 1 ? currencies[0] : null;
  const geometry = currency
    ? buildNetAssetsTrendGeometry(brokerNetAssetsSnapshots.map(snapshot => ({
        timestamp: snapshot.timestamp,
        equity: snapshot.equity
      })))
    : null;
  const hasProvisional = brokerNetAssetsSnapshots.some(snapshot => snapshot.quality === 'provisional');
  const brokerObservationCount = brokerNetAssetsSnapshots.length;
  const appDerivedObservationCount = netAssetsSnapshots.length - brokerObservationCount;
  const hasAppDerivedObservations = appDerivedObservationCount > 0;
  const latest = brokerNetAssetsSnapshots[brokerObservationCount - 1] || null;

  return (
    <section class="mt-4 rounded-xl border border-slate-800 bg-slate-950/40 p-3 sm:p-4" data-testid="portfolio-net-assets-trend">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 class="text-sm font-bold text-slate-100">{label('Net assets')}</h4>
          {latest && currency && (
            <div class="mt-1 text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
              {formatMoney(latest.equity, currency)}
              <span class="ml-2 text-[10px] font-medium text-slate-500">{label('As of')} {formatUtcDate(latest.timestamp)}</span>
            </div>
          )}
          {latest && (
            <div class="mt-1 text-[10px] text-slate-400" data-testid="net-assets-source">
              {label(getPortfolioPerformanceValuationSource(latest) === 'broker' ? 'Broker-reported' : 'App-derived fallback')}
            </div>
          )}
        </div>
        {netAssetsSnapshots.length > 0 && (
          <span class="text-[10px] tabular-nums text-slate-500">
            {label('Broker observations')}: {brokerObservationCount}
          </span>
        )}
      </div>

      {hasAppDerivedObservations && (
        <p class="mt-2 rounded-lg border border-amber-900/50 bg-amber-950/20 px-3 py-2 text-[10px] leading-4 text-amber-200" role="status" data-testid="net-assets-fallback-warning">
          {label('Some observations are app-derived fallback estimates because complete broker valuation data was unavailable. They are not broker-reported and are excluded from this chart.')}
        </p>
      )}
      {netAssetsSnapshots.length > 0 && (
        <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10px]" aria-label={label('Valuation source legend')} data-testid="net-assets-source-legend">
          {brokerObservationCount > 0 && (
            <span class="text-emerald-300">{label('Broker-reported (plotted)')}: {brokerObservationCount}</span>
          )}
          {appDerivedObservationCount > 0 && (
            <span class="text-amber-300">{label('App-derived fallback (excluded)')}: {appDerivedObservationCount}</span>
          )}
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
      ) : currencies.length !== 1 ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Currency changes within this period; a single net-assets chart is unavailable.')}
        </p>
      ) : !geometry || !currency ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Net assets history contains invalid or duplicate observations.')}
        </p>
      ) : (
        <>
          <div class="mt-3 overflow-x-auto" role="region" aria-label={label('Net assets')} tabIndex={0}>
            <svg
              class="h-52 min-w-[620px] w-full text-fuchsia-300"
              viewBox="0 0 880 210"
              role="img"
              aria-label={label('Net assets')}
              data-testid="portfolio-net-assets-svg"
            >
              <title>{label('Net assets')}</title>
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
                  <title>{formatUtcDate(point.timestamp)} · {formatMoney(point.equity, currency)} · {label('Broker-reported')}</title>
                </circle>
              ))}
            </svg>
          </div>
          {brokerObservationCount > 1 ? (
            <div class="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
              <span>{formatUtcDate(brokerNetAssetsSnapshots[0].timestamp)}</span>
              <span class="font-mono tabular-nums text-slate-300">
                {formatMoney(brokerNetAssetsSnapshots[0].equity, currency)} → {formatMoney(latest?.equity ?? brokerNetAssetsSnapshots[0].equity, currency)}
              </span>
              <span>{formatUtcDate(latest?.timestamp ?? brokerNetAssetsSnapshots[0].timestamp)}</span>
            </div>
          ) : (
            <p class="mt-2 text-[10px] text-slate-500" role="status" data-testid="net-assets-single-observation">
              {label('One broker observation is available; a trend requires at least two.')}
            </p>
          )}
          {hasProvisional && (
            <p class="mt-2 rounded-lg border border-amber-900/50 bg-amber-950/20 px-3 py-2 text-[10px] text-amber-200" role="status">
              {label('Some net assets observations are provisional.')}
            </p>
          )}
        </>
      )}
    </section>
  );
}
