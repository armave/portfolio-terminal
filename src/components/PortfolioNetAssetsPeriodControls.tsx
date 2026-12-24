import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import {
  defaultCustomNetAssetsRange
} from './portfolioNetAssetsChartFormatting';
import type {
  PortfolioPerformancePeriod,
  PortfolioPerformancePeriodPreference
} from '../services/storage';

export const NET_ASSETS_PERIOD_CONTROL_OPTIONS: ReadonlyArray<{
  period: PortfolioPerformancePeriod;
  title: string;
  accessibleLabel: string;
}> = [
  { period: 'week', title: '1W', accessibleLabel: 'One week' },
  { period: 'month', title: '1M', accessibleLabel: 'One month' },
  { period: 'quarter', title: '3M', accessibleLabel: 'Three months' },
  { period: 'half-year', title: '6M', accessibleLabel: 'Six months' },
  { period: 'ytd', title: 'YTD', accessibleLabel: 'Year to date' },
  { period: 'year', title: '1Y', accessibleLabel: 'One year' },
  { period: 'three-years', title: '3Y', accessibleLabel: 'Three years' },
  { period: 'all', title: 'ALL', accessibleLabel: 'All available history' }
];

export interface PortfolioNetAssetsPeriodControlsProps {
  periodPreference: PortfolioPerformancePeriodPreference;
  label: (value: string) => string;
  onPreferenceChange: (next: PortfolioPerformancePeriodPreference) => void;
}

export function PortfolioNetAssetsPeriodControls({
  periodPreference,
  label,
  onPreferenceChange
}: PortfolioNetAssetsPeriodControlsProps) {
  return (
    <>
      <div class="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={label('Net assets period')} data-testid="net-assets-period-controls">
        {NET_ASSETS_PERIOD_CONTROL_OPTIONS.map(({ period, title, accessibleLabel }) => (
          <button
            type="button"
            key={period}
            aria-label={label(accessibleLabel)}
            aria-pressed={periodPreference.period === period}
            class={periodPreference.period === period
              ? 'min-w-10 rounded-md border border-emerald-400 bg-emerald-500 px-2.5 py-2 text-xs font-semibold text-white shadow-sm'
              : 'min-w-10 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-300 hover:border-slate-500'}
            onClick={() => onPreferenceChange({ ...periodPreference, period })}
          >
            {label(title)}
          </button>
        ))}
        <button
          type="button"
          key="custom"
          aria-pressed={periodPreference.period === 'custom'}
          aria-label={label('Custom date range')}
          class={periodPreference.period === 'custom'
            ? 'rounded-md border border-emerald-400 bg-emerald-500 px-3 py-2 text-xs font-semibold text-white shadow-sm'
            : 'rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:border-slate-500'}
          onClick={() => onPreferenceChange({
            ...defaultCustomNetAssetsRange(),
            ...periodPreference,
            period: 'custom'
          })}
        >
          {label('Custom')}
        </button>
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
              onChange={event => onPreferenceChange({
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
              onChange={event => onPreferenceChange({
                ...periodPreference,
                period: 'custom',
                endDate: event.currentTarget.value
              })}
            />
          </label>
        </div>
      )}
    </>
  );
}
