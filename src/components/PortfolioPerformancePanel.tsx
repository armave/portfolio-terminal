import { useMemo, useState } from 'preact/hooks';
import { usePortfolioSelector } from '../store/portfolioStore';
import { getAppLanguage, translateText } from '../services/i18n';
import { buildPortfolioPerformanceReport } from '../domain/portfolioPerformanceIntegration';
import { isPortfolioPerformanceValuationSnapshot } from '../domain/portfolioPerformanceCapture';
import {
  getPortfolioPerformancePeriodPreference,
  savePortfolioPerformancePeriodPreference,
  type PortfolioPerformancePeriod,
  type PortfolioPerformancePeriodPreference
} from '../services/storage';
import { getDateTimeFormatter, getNumberFormatter } from '../utils/intlFormatters';
import { InfoTooltip } from './InfoTooltip';
import { InfoDisclosure } from './InfoDisclosure';

const PERFORMANCE_RU_COPY: Record<string, string> = {
  "Portfolio performance": "Доходность портфеля",
  "Net assets": "Чистые активы",
  "Net assets period": "Период чистых активов",
  "Year-to-date": "С начала года",
  "Past year": "За последний год",
  "Period selection": "Выбрать период",
  "Start date": "Начальная дата",
  "End date": "Конечная дата",
  "As of": "На дату",
  "No net assets observations for this period.": "За выбранный период нет наблюдений по чистым активам.",
  "Select a valid date range.": "Выберите корректный диапазон дат.",
  "Currency changes within this period; a single net-assets chart is unavailable.": "В выбранном периоде меняется валюта; единый график чистых активов недоступен.",
  "Net assets history contains invalid or duplicate observations.": "История чистых активов содержит некорректные или повторяющиеся наблюдения.",
  "Some net assets observations are provisional.": "Некоторые наблюдения чистых активов являются предварительными.",
  "Data coverage": "Покрытие данных",
  "History readiness": "Готовность истории",
  "Stored observations": "Сохранённые наблюдения",
  "Complete cashflow baseline available": "Полная базовая история денежных потоков доступна",
  "Complete cashflow baseline not confirmed": "Полная базовая история денежных потоков не подтверждена",
  "Provisional history observations": "Предварительные наблюдения истории",
  "Priced holdings": "Оценённые позиции",
  "Unpriced holdings": "Позиции без оценки",
  "Current observations": "Актуальные наблюдения",
  "Provisional observations": "Предварительные наблюдения",
  "Cashflow baseline": "Базовая история денежных потоков",
  "Complete": "Полная",
  "Incomplete": "Неполная",
  "Broker source": "Источник брокера",
  "Provider observation": "Время наблюдения провайдера",
  "Client receipt": "Время получения клиентом",
  "Not supplied": "Не предоставлено",
  "Receipt time does not establish market observation freshness.": "Время получения не подтверждает актуальность рыночного наблюдения.",
  "Cash-flow-adjusted returns from verified daily valuation history.": "Доходность с поправкой на денежные потоки по подтверждённой ежедневной истории оценки.",
  "Current": "Актуальные данные",
  "Provisional": "Предварительно",
  "History collecting": "Сбор истории",
  "Time-weighted return": "Доходность, взвешенная по времени",
  "Money-weighted return": "Доходность, взвешенная по капиталу",
  "Investment profit": "Инвестиционная прибыль",
  "Linked Modified Dietz": "Связанный метод Modified Dietz",
  "Annualized XIRR · ACT/365": "Годовая XIRR · ACT/365",
  "Since first verified valuation": "С первой подтверждённой оценки",
  "Performance is not available yet": "Доходность пока недоступна",
  "More complete source data is required.": "Требуются более полные исходные данные.",
  "Valuation observations": "Наблюдения оценки",
  "Period": "Период",
  "Observations": "Наблюдения",
  "Monthly performance": "Доходность по месяцам",
  "Month": "Месяц",
  "Period return": "Доходность за период",
  "Cumulative return": "Накопленная доходность",
  "Income and costs": "Доходы и расходы",
  "Dividends": "Дивиденды",
  "Interest income": "Процентный доход",
  "Fees": "Сборы",
  "Commissions": "Комиссии",
  "Interest": "Проценты",
  "Net income / costs": "Чистый доход / расходы",
  "Income and cost totals are explanatory and are not added again to return calculations.": "Суммы доходов и расходов приведены для справки и повторно не включаются в расчёт доходности.",
  "Latest period contribution": "Вклад за последний период",
  "Cumulative return trend": "Динамика накопленной доходности",
  "Monthly cumulative return trend": "Динамика накопленной доходности по месяцам",
  "Up to the last 12 available monthly observations": "До 12 последних доступных месячных наблюдений",
  "Other holdings": "Прочие активы",
  "Margin debt": "Маржинальный долг",
  "Cash": "Денежные средства",
  "Cash holding": "Актив за денежные средства",
  "TWR uses linked Modified Dietz, a flow-weighted approximation. MWR uses XIRR with ACT/365. Historical FX and benchmark comparison are not enabled. See Performance methodology in Settings.": "TWR использует связанный метод Modified Dietz — приближённый метод с весами денежных потоков. MWR использует XIRR с базой ACT/365. Историческая конвертация валют и сравнение с бенчмарком не включены. См. методологию доходности в настройках.",
  "The broker cashflow history contains a corrected or conflicting source record; performance is unavailable until the revision is reconciled.": "В истории денежных потоков брокера обнаружена исправленная или конфликтующая запись. До сверки этой версии расчёт доходности недоступен.",
  "A broker income/cost row ambiguously matches multiple manual Cash Activity postings; the summary is withheld until the records are reviewed.": "Операция дохода или расхода брокера неоднозначно сопоставляется с несколькими ручными записями движения средств. Сводка скрыта до проверки записей.",
  "A broker income/cost row conflicts with the category or event type of a matching manual Cash Activity posting.": "Категория или тип операции брокера противоречит соответствующей ручной записи движения средств.",
  "A broker income/cost row has the opposite signed movement from a matching manual Cash Activity posting; the summary is withheld until the records are reviewed.": "Направление денежного движения в операции брокера противоположно направлению соответствующей ручной записи. Сводка скрыта до проверки записей.",
  "The same stable broker cashflow ID contains conflicting facts; income and costs are unavailable until its revision is reconciled.": "Один и тот же стабильный идентификатор денежной операции брокера содержит противоречивые данные. До сверки версии доходы и расходы недоступны.",
  "An income or cost cashflow has an invalid amount.": "Операция дохода или расхода содержит некорректную сумму.",
  "A cash transfer or balance adjustment is missing a valid amount; performance is unavailable until its source evidence is repaired.": "В переводе денежных средств или корректировке баланса отсутствует корректная сумма. До восстановления исходных данных расчёт доходности недоступен.",
  "A trade event uses a different or unknown currency; attribution is unavailable.": "Сделка указана в другой или неизвестной валюте. Распределение доходности недоступно.",
  "A trade event has an explicit fee currency that differs from the portfolio currency; attribution is unavailable.": "Валюта комиссии сделки отличается от валюты портфеля. Распределение доходности недоступно.",
  "A sale journal event is missing valid net proceeds; sale attribution is withheld.": "В журнале продажи отсутствуют подтверждённые чистые поступления. Распределение результата продажи не выполняется.",
  "A sale journal event does not reconcile net proceeds, cash and margin-debt movements; sale attribution is withheld.": "Чистые поступления от продажи не согласуются с изменениями денежных средств и маржинального долга. Распределение результата продажи не выполняется.",
  "A buy or sell journal event is missing its ticker, gross amount, cash movement, debt movement or fee evidence required for attribution.": "В записи покупки или продажи отсутствуют данные, необходимые для распределения результата.",
  "One or more trade journal events predate explicit currency metadata; attribution is provisional.": "В некоторых записях сделок отсутствуют явные сведения о валюте. Распределение результата является предварительным."
};

export function translatePortfolioPerformanceText(value: string, language = getAppLanguage()): string {
  if (language === 'ru') return PERFORMANCE_RU_COPY[value] || translateText(value, language);
  return value;
}

function label(value: string): string {
  return translatePortfolioPerformanceText(value);
}

function formatPercent(value: number): string {
  return getNumberFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    style: 'percent',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value);
}

function formatMoney(value: number, currency: string): string {
  return getNumberFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2
  }).format(value);
}

function formatDate(value: number | undefined): string {
  if (!Number.isFinite(value)) return '—';
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(new Date(value as number));
}

function statusTone(status: 'available' | 'provisional' | 'unavailable'): string {
  if (status === 'available') return 'border-emerald-800/70 bg-emerald-950/25 text-emerald-300';
  if (status === 'provisional') return 'border-amber-800/70 bg-amber-950/20 text-amber-200';
  return 'border-slate-700 bg-slate-900 text-slate-300';
}

function displayItemKey(key: string): string {
  if (key.startsWith('position:')) return key.slice('position:'.length);
  if (key.startsWith('cash-holding:')) return key.slice('cash-holding:'.length) + ' · ' + label('Cash holding');
  if (key === 'other-holdings') return label('Other holdings');
  if (key === 'margin-debt') return label('Margin debt');
  if (key === 'cash') return label('Cash');
  return key;
}

export interface MonthlyTrendInput {
  period: string;
  cumulativeReturn: number;
}

export interface MonthlyTrendCoordinate extends MonthlyTrendInput {
  x: number;
  y: number;
}

export interface MonthlyTrendGeometry {
  points: MonthlyTrendCoordinate[];
  zeroY: number;
}

/** Project existing cumulative monthly returns into a zero-inclusive SVG chart. */
export function buildMonthlyTrendGeometry(
  points: readonly MonthlyTrendInput[]
): MonthlyTrendGeometry | null {
  if (points.length < 2 || points.some(point =>
    typeof point.period !== 'string' || !point.period.trim() || !Number.isFinite(point.cumulativeReturn)
  )) return null;

  const values = points.map(point => point.cumulativeReturn);
  const minimum = Math.min(0, ...values);
  const maximum = Math.max(0, ...values);
  const padding = Math.max((maximum - minimum) * 0.12, 0.01);
  const lowerBound = minimum - padding;
  const upperBound = maximum + padding;
  const left = 20;
  const right = 620;
  const top = 10;
  const bottom = 92;
  const yFor = (value: number) => bottom - ((value - lowerBound) / (upperBound - lowerBound)) * (bottom - top);

  return {
    points: points.map((point, index) => ({
      ...point,
      x: left + ((right - left) * index) / (points.length - 1),
      y: yFor(point.cumulativeReturn)
    })),
    zeroY: yFor(0)
  };
}



const NET_ASSETS_DAY_MS = 86_400_000;

export interface NetAssetsTrendInput {
  timestamp: number;
  equity: number;
}

export interface NetAssetsTrendCoordinate extends NetAssetsTrendInput {
  x: number;
  y: number;
}

export interface NetAssetsTrendGridline {
  value: number;
  y: number;
}

export interface NetAssetsTrendGeometry {
  points: NetAssetsTrendCoordinate[];
  gridlines: NetAssetsTrendGridline[];
}

/** Validate strict UTC date-only inputs without relying on the host timezone. */
function parseUtcDateInput(value: string | undefined): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const timestamp = Date.parse(value + 'T00:00:00.000Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) return null;
  return timestamp;
}

export interface NetAssetsPeriodBounds {
  startAt: number;
  endAt: number;
}

/** Resolve chart period boundaries using UTC calendar dates, never host-local dates. */
export function buildNetAssetsPeriodBounds(
  preference: PortfolioPerformancePeriodPreference,
  now = Date.now()
): NetAssetsPeriodBounds | null {
  if (!Number.isFinite(now) || now < 0) return null;
  const endAt = Math.floor(now);
  const current = new Date(endAt);
  let startAt: number;

  if (preference.period === 'month') {
    startAt = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1);
  } else if (preference.period === 'ytd') {
    startAt = Date.UTC(current.getUTCFullYear(), 0, 1);
  } else if (preference.period === 'year') {
    startAt = Math.max(0, endAt - 365 * NET_ASSETS_DAY_MS);
  } else {
    const start = parseUtcDateInput(preference.startDate);
    const end = parseUtcDateInput(preference.endDate);
    if (start === null || end === null || start > end) return null;
    return { startAt: start, endAt: end + NET_ASSETS_DAY_MS - 1 };
  }

  return { startAt, endAt };
}

/** Project validated account-currency equity observations into an SVG chart. */
export function buildNetAssetsTrendGeometry(
  input: readonly NetAssetsTrendInput[]
): NetAssetsTrendGeometry | null {
  if (input.length === 0 || input.some(point =>
    !Number.isSafeInteger(point.timestamp) ||
    point.timestamp <= 0 ||
    typeof point.equity !== 'number' ||
    !Number.isFinite(point.equity)
  )) return null;

  const points = input.slice().sort((a, b) => a.timestamp - b.timestamp);
  if (points.some((point, index) => index > 0 && point.timestamp === points[index - 1].timestamp)) return null;

  const values = points.map(point => point.equity);
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const spread = maximum - minimum;
  const padding = spread > 0
    ? spread * 0.1
    : Math.max(Math.abs(maximum) * 0.04, 1);
  const lowerBound = minimum - padding;
  const upperBound = maximum + padding;
  const left = 86;
  const right = 738;
  const top = 18;
  const bottom = 178;
  const yFor = (value: number) =>
    bottom - ((value - lowerBound) / (upperBound - lowerBound)) * (bottom - top);

  return {
    points: points.map((point, index) => ({
      ...point,
      x: points.length === 1
        ? (left + right) / 2
        : left + ((right - left) * index) / (points.length - 1),
      y: yFor(point.equity)
    })),
    gridlines: Array.from({ length: 5 }, (_, index) => {
      const value = upperBound - ((upperBound - lowerBound) * index) / 4;
      return { value, y: yFor(value) };
    })
  };
}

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

export function PortfolioPerformancePanel() {
  const history = usePortfolioSelector(
    (state) => ({
      performanceValuations: state.performanceValuations || [],
      transactionEvents: state.transactionEvents || [],
      cashflows: state.cashflows || []
    }),
    (previous, next) =>
      previous.performanceValuations === next.performanceValuations &&
      previous.transactionEvents === next.transactionEvents &&
      previous.cashflows === next.cashflows
  );

  const [periodPreference, setPeriodPreference] = useState<PortfolioPerformancePeriodPreference>(() => {
    const saved = getPortfolioPerformancePeriodPreference();
    if (saved.period !== 'custom') return saved;
    return { ...defaultCustomNetAssetsRange(), ...saved };
  });
  const updatePeriodPreference = (next: PortfolioPerformancePeriodPreference) => {
    setPeriodPreference(next);
    savePortfolioPerformancePeriodPreference(next);
  };
  const report = useMemo(() => buildPortfolioPerformanceReport(history), [history]);
  const statusLabel = report.status === 'available'
    ? 'Current'
    : report.status === 'provisional'
      ? 'Provisional'
      : 'History collecting';
  const currency = report.currency || 'USD';
  const monthlyTrendPoints = report.monthlySeries?.status === 'unavailable'
    ? []
    : report.monthlySeries?.value.points.slice(-12) || [];
  const monthlyTrend = buildMonthlyTrendGeometry(monthlyTrendPoints);
  const monthlyPoints = report.monthlySeries?.status === 'unavailable'
    ? []
    : report.monthlySeries?.value.points.slice(-6) || [];
  const sourceCoverage = report.sourceCoverage;
  const dateLabel = (value: number | null | undefined) => value == null ? label('Not supplied') : formatDate(value);
  const netAssetsBounds = buildNetAssetsPeriodBounds(periodPreference);
  const netAssetsSnapshots = netAssetsBounds
    ? history.performanceValuations
      .filter(isPortfolioPerformanceValuationSnapshot)
      .filter(snapshot =>
        snapshot.timestamp >= netAssetsBounds.startAt &&
        snapshot.timestamp <= netAssetsBounds.endAt
      )
      .slice()
      .sort((a, b) => a.timestamp - b.timestamp)
    : [];
  const netAssetsCurrencies = [...new Set(netAssetsSnapshots.map(snapshot => snapshot.currency))];
  const netAssetsCurrency = netAssetsCurrencies.length === 1 ? netAssetsCurrencies[0] : null;
  const netAssetsGeometry = netAssetsCurrency
    ? buildNetAssetsTrendGeometry(netAssetsSnapshots.map(snapshot => ({
        timestamp: snapshot.timestamp,
        equity: snapshot.equity
      })))
    : null;
  const netAssetsHasProvisional = netAssetsSnapshots.some(snapshot => snapshot.quality === 'provisional');
  const netAssetsLatest = netAssetsSnapshots[netAssetsSnapshots.length - 1] || null;
  const customRangeDefaults = defaultCustomNetAssetsRange();
  const attributionItems = report.latestAttribution?.status === 'unavailable'
    ? []
    : [...(report.latestAttribution?.value.items || [])]
      .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
      .slice(0, 8);

  return (
    <section
      class="mt-3 rounded-xl border border-slate-800 bg-slate-950/50 p-3 sm:p-4"
      aria-labelledby="portfolioPerformanceTitle"
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="flex items-center gap-1">
          <h3 id="portfolioPerformanceTitle" class="text-sm font-bold text-slate-100">
            {label('Portfolio performance')}
          </h3>
          <InfoTooltip label={label('Portfolio performance')}>
            {label('Cash-flow-adjusted returns from verified daily valuation history.')}
          </InfoTooltip>
        </div>
        <span class={'rounded-full border px-2.5 py-1 text-[10px] font-semibold ' + statusTone(report.status)}>
          {label(statusLabel)}
        </span>
      </div>

      {report.status === 'unavailable' && (
        <div class="mt-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3" data-testid="performance-history-readiness">
          <h4 class="text-xs font-semibold text-slate-200">{label('History readiness')}</h4>
          <div class="mt-2 grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-3">
            <div><div class="text-slate-500">{label('Stored observations')}</div><div class="mt-0.5 font-mono tabular-nums text-slate-200">{report.historyReadiness.storedObservations}</div></div>
            <div><div class="text-slate-500">{label('Provisional history observations')}</div><div class="mt-0.5 font-mono tabular-nums text-slate-200">{report.historyReadiness.provisionalObservations}</div></div>
            <div class={report.historyReadiness.completeCashflowBaselinePresent ? 'text-emerald-300' : 'text-amber-200'}>
              {label(report.historyReadiness.completeCashflowBaselinePresent ? 'Complete cashflow baseline available' : 'Complete cashflow baseline not confirmed')}
            </div>
          </div>
        </div>
      )}

      {sourceCoverage && (
        <div class="mt-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3" data-testid="performance-source-coverage">
          <div class="flex items-center gap-1">
            <h4 class="text-xs font-semibold text-slate-200">{label('Data coverage')}</h4>
            <InfoTooltip label={label('Data coverage')}>{label('Receipt time does not establish market observation freshness.')}</InfoTooltip>
          </div>
          <div class="mt-2 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
            <div><div class="text-slate-500">{label('Priced holdings')}</div><div class="mt-0.5 font-mono tabular-nums text-slate-200">{sourceCoverage.pricedHoldings}</div></div>
            <div><div class="text-slate-500">{label('Unpriced holdings')}</div><div class="mt-0.5 font-mono tabular-nums text-slate-200">{sourceCoverage.unpricedHoldings}</div></div>
            <div><div class="text-slate-500">{label('Current observations')}</div><div class="mt-0.5 font-mono tabular-nums text-slate-200">{sourceCoverage.currentObservations}</div></div>
            <div><div class="text-slate-500">{label('Provisional observations')}</div><div class="mt-0.5 font-mono tabular-nums text-slate-200">{sourceCoverage.provisionalObservations}</div></div>
          </div>
          <div class="mt-2 grid grid-cols-1 gap-1 text-[10px] text-slate-400 sm:grid-cols-2">
            <div>{label('Cashflow baseline')}: <span class={sourceCoverage.cashflowHistoryComplete ? 'text-emerald-300' : 'text-amber-200'}>{label(sourceCoverage.cashflowHistoryComplete ? 'Complete' : 'Incomplete')}</span></div>
            <div>{label('Broker source')}: <span class="text-slate-200">{sourceCoverage.provider || label('Not supplied')}</span></div>
            <div>{label('Provider observation')}: <span class="text-slate-200">{dateLabel(sourceCoverage.brokerObservedAt)}</span></div>
            <div>{label('Client receipt')}: <span class="text-slate-200">{dateLabel(sourceCoverage.brokerReceivedAt)}</span></div>
          </div>
        </div>
      )}



      <section class="mt-4 rounded-xl border border-slate-800 bg-slate-950/40 p-3 sm:p-4" data-testid="portfolio-net-assets-trend">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h4 class="text-sm font-bold text-slate-100">{label('Net assets')}</h4>
            {netAssetsLatest && netAssetsCurrency && (
              <div class="mt-1 text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
                {formatMoney(netAssetsLatest.equity, netAssetsCurrency)}
                <span class="ml-2 text-[10px] font-medium text-slate-500">{label('As of')} {formatUtcDate(netAssetsLatest.timestamp)}</span>
              </div>
            )}
          </div>
          {netAssetsSnapshots.length > 0 && (
            <span class="text-[10px] tabular-nums text-slate-500">
              {label('Observations')}: {netAssetsSnapshots.length}
            </span>
          )}
        </div>

        <div class="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={label('Net assets period')} data-testid="net-assets-period-controls">
          {([
            ['month', 'Month'],
            ['ytd', 'Year-to-date'],
            ['year', 'Past year'],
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
                value={periodPreference.startDate || customRangeDefaults.startDate}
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
                value={periodPreference.endDate || customRangeDefaults.endDate}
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

        {!netAssetsBounds ? (
          <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
            {label('Select a valid date range.')}
          </p>
        ) : netAssetsSnapshots.length === 0 ? (
          <p class="mt-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-400" role="status">
            {label('No net assets observations for this period.')}
          </p>
        ) : netAssetsCurrencies.length !== 1 ? (
          <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
            {label('Currency changes within this period; a single net-assets chart is unavailable.')}
          </p>
        ) : !netAssetsGeometry || !netAssetsCurrency ? (
          <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
            {label('Net assets history contains invalid or duplicate observations.')}
          </p>
        ) : (
          <>
            <div class="mt-3 overflow-x-auto" role="region" aria-label={label('Net assets')} tabIndex={0}>
              <svg
                class="h-52 min-w-[560px] w-full text-fuchsia-300"
                viewBox="0 0 760 210"
                role="img"
                aria-label={label('Net assets')}
                data-testid="portfolio-net-assets-svg"
              >
                <title>{label('Net assets')}</title>
                {netAssetsGeometry.gridlines.map((line, index) => (
                  <g key={index}>
                    <line x1="86" x2="738" y1={line.y} y2={line.y} stroke="currentColor" strokeDasharray="3 5" class="text-slate-800" />
                    <text x="78" y={line.y + 3.5} textAnchor="end" class="fill-slate-500" fontSize="10">
                      {formatMoney(line.value, netAssetsCurrency)}
                    </text>
                  </g>
                ))}
                <polygon
                  points={netAssetsGeometry.points.map(point => point.x + ',' + point.y).join(' ') + ' ' +
                    netAssetsGeometry.points[netAssetsGeometry.points.length - 1].x + ',178 ' +
                    netAssetsGeometry.points[0].x + ',178'}
                  fill="currentColor"
                  opacity="0.09"
                />
                <polyline
                  points={netAssetsGeometry.points.map(point => point.x + ',' + point.y).join(' ')}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {netAssetsGeometry.points.map(point => (
                  <circle key={point.timestamp} cx={point.x} cy={point.y} r="3.5" fill="currentColor">
                    <title>{formatUtcDate(point.timestamp)} · {formatMoney(point.equity, netAssetsCurrency)}</title>
                  </circle>
                ))}
              </svg>
            </div>
            <div class="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
              <span>{formatUtcDate(netAssetsSnapshots[0].timestamp)}</span>
              <span class="font-mono tabular-nums text-slate-300">
                {formatMoney(netAssetsSnapshots[0].equity, netAssetsCurrency)} → {formatMoney(netAssetsLatest?.equity ?? netAssetsSnapshots[0].equity, netAssetsCurrency)}
              </span>
              <span>{formatUtcDate(netAssetsLatest?.timestamp ?? netAssetsSnapshots[0].timestamp)}</span>
            </div>
            {netAssetsHasProvisional && (
              <p class="mt-2 rounded-lg border border-amber-900/50 bg-amber-950/20 px-3 py-2 text-[10px] text-amber-200" role="status">
                {label('Some net assets observations are provisional.')}
              </p>
            )}
          </>
        )}
      </section>

      {report.status === 'unavailable' ? (
        <div class="mt-3 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
          <p class="text-xs font-semibold text-slate-200">{label('Performance is not available yet')}</p>
          <p class="mt-1 text-xs leading-5 text-slate-400">{label(report.reason || 'More complete source data is required.')}</p>
          <p class="mt-2 text-[10px] text-slate-500">
            {label('Valuation observations')}: {report.observationCount}
          </p>
        </div>
      ) : (
        <>
          <div class="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            <div class="min-w-0 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
              <div class="break-words text-[10px] text-slate-500">{label('Time-weighted return')}</div>
              <div class="mt-1 break-words text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
                {report.timeWeighted && report.timeWeighted.status !== 'unavailable'
                  ? formatPercent(report.timeWeighted.value.totalReturn)
                  : '—'}
              </div>
              <div class="mt-1 text-[10px] text-slate-500">{label('Linked Modified Dietz')}</div>
            </div>
            <div class="min-w-0 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
              <div class="break-words text-[10px] text-slate-500">{label('Money-weighted return')}</div>
              <div class="mt-1 break-words text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
                {report.moneyWeighted && report.moneyWeighted.status !== 'unavailable'
                  ? formatPercent(report.moneyWeighted.value.annualizedReturn)
                  : '—'}
              </div>
              <div class="mt-1 text-[10px] text-slate-500">{label('Annualized XIRR · ACT/365')}</div>
            </div>
            <div class="min-w-0 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
              <div class="break-words text-[10px] text-slate-500">{label('Investment profit')}</div>
              <div class="mt-1 break-words text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
                {report.profit === undefined ? '—' : formatMoney(report.profit, currency)}
              </div>
              <div class="mt-1 text-[10px] text-slate-500">{label('Since first verified valuation')}</div>
            </div>
          </div>

          <div class="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-[10px] text-slate-400" data-testid="performance-period">
            <span class="min-w-0 break-words"><strong class="font-semibold text-slate-300">{label('Represented period')}:</strong> {formatDate(report.startAt)} — {formatDate(report.endAt)}</span>
            <span class="shrink-0 tabular-nums">{label('Observations')}: {report.observationCount}</span>
          </div>
          {report.status === 'provisional' && <p class="mt-2 rounded-lg border border-amber-900/50 bg-amber-950/20 px-3 py-2 text-[10px] leading-relaxed text-amber-200" role="status">{label('Some valuation observations in this represented period are provisional; treat the return figures as provisional.')}</p>}

          {monthlyTrend && (
            <section class="mt-4 rounded-lg border border-slate-800 bg-slate-900/50 p-3" data-testid="performance-cumulative-trend">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <h4 class="text-xs font-semibold text-slate-200">{label('Cumulative return trend')}</h4>
                <span class="text-[10px] text-slate-500">{label('Up to the last 12 available monthly observations')}</span>
              </div>
              <div class="mt-2 overflow-x-auto" role="region" aria-label={label('Monthly cumulative return trend')} tabIndex={0}>
              <svg
                class="h-28 min-w-[480px] w-full text-cyan-300"
                viewBox="0 0 640 104"
                role="img"
                aria-label={label('Monthly cumulative return trend')}
              >
                <title>{label('Monthly cumulative return trend')}</title>
                <line x1="20" x2="620" y1={monthlyTrend.zeroY} y2={monthlyTrend.zeroY} stroke="currentColor" strokeDasharray="4 5" class="text-slate-600" />
                <polyline
                  points={monthlyTrend.points.map(point => point.x + ',' + point.y).join(' ')}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {monthlyTrend.points.map(point => (
                  <circle key={point.period} cx={point.x} cy={point.y} r="3.5" fill="currentColor" />
                ))}
              </svg>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
                <span>{monthlyTrendPoints[0].period}</span>
                <span class="font-mono tabular-nums text-slate-300">
                  {label('Cumulative return')}: {formatPercent(monthlyTrendPoints[0].cumulativeReturn)} → {formatPercent(monthlyTrendPoints[monthlyTrendPoints.length - 1].cumulativeReturn)}
                </span>
                <span>{monthlyTrendPoints[monthlyTrendPoints.length - 1].period}</span>
              </div>
            </section>
          )}

          {monthlyPoints.length > 0 && (
            <div class="mt-4">
              <h4 class="text-xs font-semibold text-slate-200">{label('Monthly performance')}</h4>
              <div class="mt-2 overflow-x-auto">
                <table class="w-full min-w-[380px] text-xs">
                  <thead class="text-[10px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th scope="col" class="sticky left-0 z-10 bg-slate-950/95 py-2 pr-3 text-left">{label('Month')}</th>
                      <th scope="col" class="py-2 px-3 text-right">{label('Period return')}</th>
                      <th scope="col" class="py-2 pl-3 text-right">{label('Cumulative return')}</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-800">
                    {monthlyPoints.map(point => (
                      <tr key={point.period}>
                        <td class="sticky left-0 z-10 bg-slate-950/95 py-2 pr-3 text-slate-300">{point.period}</td>
                        <td class="py-2 px-3 text-right font-mono tabular-nums text-slate-200">{formatPercent(point.periodReturn)}</td>
                        <td class="py-2 pl-3 text-right font-mono tabular-nums text-slate-200">{formatPercent(point.cumulativeReturn)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {report.incomeCosts?.status !== 'unavailable' && report.incomeCosts && (
            <div class="mt-4">
              <div class="flex items-center gap-1">
                <h4 class="text-xs font-semibold text-slate-200">{label('Income and costs')}</h4>
                <InfoTooltip label={label('Income and costs')}>{label('Income and cost totals are explanatory and are not added again to return calculations.')}</InfoTooltip>
              </div>
              <div class="mt-2 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-3 xl:grid-cols-6">
                {([
                  ['Dividends', report.incomeCosts.value.dividends],
                  ['Interest income', report.incomeCosts.value.interestIncome],
                  ['Fees', -report.incomeCosts.value.fees],
                  ['Commissions', -report.incomeCosts.value.commissions],
                  ['Interest', -report.incomeCosts.value.interest],
                  ['Net income / costs', report.incomeCosts.value.netIncomeAndCosts]
                ] as Array<[string, number]>).map(([name, value]) => (
                  <div key={name} class="rounded-lg bg-slate-900/70 p-2">
                    <div class="text-[10px] text-slate-500">{label(name)}</div>
                    <div class="mt-1 font-mono tabular-nums text-slate-200">{formatMoney(value, currency)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {attributionItems.length > 0 && report.latestAttribution?.status !== 'unavailable' && (
            <div class="mt-4">
              <h4 class="text-xs font-semibold text-slate-200">{label('Latest period contribution')}</h4>
              <div class="mt-2 space-y-2">
                {attributionItems.map(item => (
                  <div key={item.key} class="flex items-center justify-between gap-3 text-[11px]">
                    <span class="min-w-0 truncate text-slate-400">{displayItemKey(item.key)}</span>
                    <span class="shrink-0 font-mono tabular-nums text-slate-200">
                      {formatMoney(item.profit, currency)} · {formatPercent(item.contribution)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {report.warnings.length > 0 && (
        <ul class="mt-3 space-y-1 border-t border-slate-800 pt-3 text-[10px] leading-4 text-amber-200">
          {report.warnings.slice(0, 5).map((warning, index) => <li key={index}>• {label(warning)}</li>)}
        </ul>
      )}

      <InfoDisclosure label={label('Performance methodology')} className="mt-3">
        <p>{label('TWR uses linked Modified Dietz, a flow-weighted approximation. MWR uses XIRR with ACT/365. Historical FX and benchmark comparison are not enabled. See Performance methodology in Settings.')}</p>
      </InfoDisclosure>
    </section>
  );
}
