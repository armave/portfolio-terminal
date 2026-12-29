import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { createPortal } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ScenarioCalculator } from '../features/scenarios/scenarioCalculator';
import {
  addCalendarDays,
  getExitDayOffset,
  getExitDurationParts,
  loadExitComparisonPreferences,
  saveExitComparisonPreferences,
  toLocalIsoDate,
  type ExitComparisonPeriodInput,
  type ExitComparisonSavedResult
} from '../features/scenarios/exitComparisonPreferences';
import { usePortfolio } from '../store/portfolioStore';
import { getExitComparisonReference, type ExitComparisonReferencePosition } from '../features/scenarios/exitComparisonReference';
import { formatExitComparisonDate, getProjectedCashDebtStatus, parseScenarioSignedMoney } from '../features/scenarios/exitComparisonPresentation';
import { formatQuoteLastFetched, formatUSD, formatUSDDisplayValue, getQuoteFreshness } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import { useDialogFocus } from '../ui/dialogFocus';
import { ModalFrame } from './ModalFrame';
import { BrokerScenarioCapacityNotice } from './BrokerScenarioCapacityNotice';
import { InfoTooltip } from './InfoTooltip';
import { getDateTimeFormatter, getNumberFormatter } from '../utils/intlFormatters';

interface ExitComparisonModalProps {
  initialTicker?: string;
  storageKey: string;
  onClose: () => void;
}

const PERIOD_PRESETS = [0, 7, 14, 30, 60, 90, 180];

function makeDefaultPeriods(position?: ExitComparisonReferencePosition, today = toLocalIsoDate()): [ExitComparisonPeriodInput, ExitComparisonPeriodInput] {
  const reference = getExitComparisonReference(position);
  const firstPrice = reference.price === null ? '' : reference.price.toFixed(2);
  const secondPrice = reference.price === null ? '' : (reference.price * 1.03).toFixed(2);
  return [
    { date: today, price: firstPrice },
    { date: addCalendarDays(today, 14), price: secondPrice }
  ];
}

function formatSignedMoney(value: number): string {
  return (value > 0 ? '+' : value < 0 ? '−' : '') + formatUSD(Math.abs(value));
}

function formatSavedTime(timestamp: number, language: 'en' | 'ru'): string {
  try {
    return getDateTimeFormatter(language === 'ru' ? 'ru-RU' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

function formatDurationUnit(value: number, unit: 'month' | 'day', language: 'en' | 'ru'): string {
  try {
    return getNumberFormatter(language === 'ru' ? 'ru-RU' : 'en-US', {
      style: 'unit',
      unit,
      unitDisplay: 'long'
    }).format(value);
  } catch {
    const englishUnit = unit === 'month'
      ? (value === 1 ? 'month' : 'months')
      : (value === 1 ? 'day' : 'days');
    return value + ' ' + englishUnit;
  }
}

function formatLongDuration(days: number, language: 'en' | 'ru'): string {
  const parts = getExitDurationParts(days);
  if (!parts) return formatDurationUnit(days, 'day', language);
  const units: string[] = [];
  if (parts.months > 0) units.push(formatDurationUnit(parts.months, 'month', language));
  if (parts.days > 0) units.push(formatDurationUnit(parts.days, 'day', language));
  return units.join(language === 'ru' ? ' и ' : ' and ');
}

function formatPresetPeriod(days: number, language: 'en' | 'ru'): string {
  if (days === 0) return translateText('Today', language);
  if (days <= 31) return days + 'd';
  return formatLongDuration(days, language);
}

function translatePeriodName(days: number, language: 'en' | 'ru'): string {
  if (days === 0) return translateText('Today', language);
  if (days > 31) {
    return translateText('In {duration}', language).replace('{duration}', formatLongDuration(days, language));
  }
  return translateText('In {days} days', language).replace('{days}', String(days));
}

function formatResultColumn(
  column: string,
  index: number,
  isFresh: boolean,
  offsets: Array<number | null>,
  dates: string[],
  prices: number[],
  language: 'en' | 'ru'
): string {
  const date = dates[index];
  if (isFresh && offsets[index] !== null && date && Number.isFinite(prices[index]) && prices[index] > 0) {
    return formatExitComparisonDate(date, language) + ' · ' + formatUSD(prices[index]);
  }
  const savedDate = column.match(/^(\d{4}-\d{2}-\d{2})\s·\s(.+)$/);
  if (savedDate) {
    return formatExitComparisonDate(savedDate[1], language) + ' · ' + formatUSDDisplayValue(savedDate[2]);
  }
  return column
    .replace(/\s·\sBEST$/, '')
    .replace(/^Today(?=\s·)/, translateText('Today', language))
    .replace(/^(\d+) Days(?=\s·)/, (_match, value: string) => translatePeriodName(Number(value), language));
}

function formatSavedResultColumn(date: string, price: number, fallback: string): string {
  return getExitDayOffset(date, date) === 0 && Number.isFinite(price) && price > 0
    ? date + ' · ' + formatUSD(price)
    : fallback;
}

function getScenarioValueClass(kind: string | undefined, value: string): string {
  if (kind === 'result') return 'font-bold text-emerald-200';
  if (kind === 'balance') {
    const status = getProjectedCashDebtStatus(value);
    if (status === 'debt') return 'font-bold text-rose-200';
    if (status === 'cash') return 'font-semibold text-cyan-100';
    return 'font-semibold text-slate-200';
  }
  if (kind === 'fee' && value !== '—') return 'text-slate-100';
  return 'text-slate-300';
}

function getBalanceCaption(value: string, language: 'en' | 'ru'): string {
  const status = getProjectedCashDebtStatus(value);
  if (status === 'debt') return translateText('Remaining margin debt', language);
  if (status === 'cash') return translateText('Available cash balance', language);
  if (status === 'settled') return translateText('No remaining cash or margin debt', language);
  return '';
}

function resultsMatch(left: ExitComparisonSavedResult | null, right: ExitComparisonSavedResult): boolean {
  if (!left || left.columns.some((value, index) => value !== right.columns[index]) || left.rows.length !== right.rows.length) return false;
  return left.rows.every((row, index) => {
    const other = right.rows[index];
    return row.label === other.label &&
      row.values.every((value, valueIndex) => value === other.values[valueIndex]) &&
      (row.deltas || []).every((value, valueIndex) => value === (other.deltas || [])[valueIndex]);
  });
}

export function ExitComparisonModal({ initialTicker, storageKey, onClose }: ExitComparisonModalProps) {
  const state = usePortfolio();
  const language = getAppLanguage();
  const tickers = Object.keys(state.positions || {}).filter((ticker) => Number(state.positions[ticker]?.shares) > 0).sort();
  const savedPreferences = useMemo(() => loadExitComparisonPreferences(storageKey), [storageKey]);
  const requestedTicker = initialTicker?.toUpperCase();
  const defaultTicker = requestedTicker && tickers.includes(requestedTicker)
    ? requestedTicker
    : savedPreferences?.ticker && tickers.includes(savedPreferences.ticker)
      ? savedPreferences.ticker
      : tickers.includes(String(state.activeView || '').toUpperCase())
        ? String(state.activeView).toUpperCase()
        : tickers[0] || '';
  const restoredPreferences = savedPreferences && savedPreferences.ticker === defaultTicker &&
    (!requestedTicker || requestedTicker === savedPreferences.ticker)
    ? savedPreferences
    : null;

  const [ticker, setTicker] = useState(defaultTicker);
  const [periods, setPeriods] = useState<[ExitComparisonPeriodInput, ExitComparisonPeriodInput]>(() =>
    restoredPreferences?.periods ?? makeDefaultPeriods(state.positions[defaultTicker])
  );
  const [savedResult, setSavedResult] = useState<ExitComparisonSavedResult | null>(() => restoredPreferences?.lastResult ?? null);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(() => restoredPreferences?.lastResult?.savedAt ?? null);
  const dialogRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const today = toLocalIsoDate();
  const maximumDate = addCalendarDays(today, 3650);
  const position = ticker ? state.positions[ticker] : undefined;
  const reference = getExitComparisonReference(position, ticker);
  const referencePrice = reference.price;
  const shares = Number(position?.shares) || 0;
  const quoteFreshness = position && reference.source === 'quote' ? getQuoteFreshness(position) : null;
  const quoteFreshnessLabel = quoteFreshness === 'fresh' ? 'Fresh'
    : quoteFreshness === 'stale' ? 'Stale'
      : quoteFreshness === 'delayed' ? 'Delayed'
        : quoteFreshness === 'unknown' ? 'Unknown' : 'Not fetched';
  const quoteSource = position?.quoteSource || position?.quoteDetails?.provider || translateText('Quote source unknown', language);
  const quoteLastFetched = position
    ? formatQuoteLastFetched(position)
    : translateText('Last fetched time unavailable', language);
  const referenceInfo = reference.source === 'manual'
    ? translateText('Manual / trade price', language)
    : reference.source === 'quote'
      ? [
          translateText('Latest quote', language),
          quoteSource,
          translateText(quoteFreshnessLabel, language),
          quoteLastFetched
        ].join(' · ')
      : reference.source === 'average-entry'
        ? translateText('Average entry', language) + ' · ' + translateText('Based on complete tracked lots', language)
        : '';

  const offsets = periods.map((period) => getExitDayOffset(period.date, today));
  const prices = periods.map((period) => Number(period.price));
  const inputsValid = Boolean(position && shares > 0 &&
    offsets.every((days) => days !== null) &&
    prices.every((price) => Number.isFinite(price) && price > 0));

  const preview = useMemo(() => {
    if (!ticker || !position || !inputsValid) return null;
    const scenarios = offsets.map((days, index) => ({
      label: translatePeriodName(days as number, language),
      days: days as number,
      price: prices[index]
    }));
    return ScenarioCalculator.previewExitComparison(ticker, scenarios);
  }, [state, ticker, periods[0].date, periods[0].price, periods[1].date, periods[1].price, inputsValid, language]);
  const resultData = preview?.type === 'res' && preview.modal?.kind === 'exit-comparison' ? preview.modal : null;
  const displayedResult = resultData ?? (!inputsValid ? savedResult : null);
  const netRow = displayedResult?.rows.find((row) => row.label === 'Net P&L');
  const netValues = netRow?.values.map(parseScenarioSignedMoney) ?? [];
  const netDifference = netValues.length === 2 && netValues[0] !== null && netValues[1] !== null
    ? netValues[1] - netValues[0]
    : null;
  const bestIndex = netRow?.deltas?.findIndex((delta) => delta?.includes('BEST')) ?? -1;

  const requestClose = () => { closeRef.current?.(); };

  useDialogFocus(dialogRef, { initialFocusRef: closeButtonRef, onEscape: requestClose });

  useEffect(() => {
    if (!ticker) return;
    const nextResult: ExitComparisonSavedResult | null = resultData ? {
      savedAt: Date.now(),
      columns: [
        formatSavedResultColumn(periods[0].date, prices[0], resultData.columns[0]),
        formatSavedResultColumn(periods[1].date, prices[1], resultData.columns[1])
      ],
      rows: resultData.rows.map((row) => ({
        label: row.label,
        values: [row.values[0] ?? '—', row.values[1] ?? '—'],
        ...(row.kind ? { kind: row.kind } : {}),
        ...(row.deltas ? { deltas: [row.deltas[0], row.deltas[1]] } : {})
      })),
      note: resultData.note,
      summary: preview?.text ?? ''
    } : savedResult;
    if (nextResult) {
      const snapshot = nextResult;
      if (resultData && resultsMatch(savedResult, snapshot) && lastSavedAt !== null) {
        snapshot.savedAt = lastSavedAt;
      }
      saveExitComparisonPreferences(storageKey, {
        version: 1,
        ticker,
        periods,
        lastResult: snapshot
      });
      if (resultData && snapshot.savedAt !== lastSavedAt) {
        setSavedResult(snapshot);
        setLastSavedAt(snapshot.savedAt);
      }
    } else {
      saveExitComparisonPreferences(storageKey, {
        version: 1,
        ticker,
        periods,
        lastResult: null
      });
    }
  }, [storageKey, ticker, periods[0].date, periods[0].price, periods[1].date, periods[1].price, resultData?.columns.join('|'), preview?.text, savedResult, lastSavedAt]);

  const updatePeriod = (index: 0 | 1, changes: Partial<ExitComparisonPeriodInput>) => {
    setPeriods((previous) => previous.map((period, periodIndex) =>
      periodIndex === index ? { ...period, ...changes } : period
    ) as [ExitComparisonPeriodInput, ExitComparisonPeriodInput]);
  };

  const changeTicker = (nextTicker: string) => {
    setTicker(nextTicker);
    setPeriods(makeDefaultPeriods(state.positions[nextTicker]));
    setSavedResult(null);
    setLastSavedAt(null);
  };

  const setPeriodOffset = (index: 0 | 1, days: number) => {
    updatePeriod(index, { date: addCalendarDays(today, days) });
  };

  const resetPeriods = () => {
    setPeriods(makeDefaultPeriods(position));
    setSavedResult(null);
    setLastSavedAt(null);
  };

  const swapPeriods = () => {
    setPeriods(([first, second]) => [second, first]);
    setSavedResult(null);
    setLastSavedAt(null);
  };

  const useReferencePrice = (index: 0 | 1, increase = 1) => {
    if (reference.price === null) return;
    updatePeriod(index, { price: (reference.price * increase).toFixed(2) });
  };

  const periodCards = ([0, 1] as const).map((index) => {
    const offset = offsets[index];
    const periodName = offset === null ? translateText('Choose a valid date', language) : translatePeriodName(offset, language);
    const label = index === 0 ? translateText('Period A', language) : translateText('Period B', language);
    const period = periods[index];
    return (
      <section key={label} class="min-w-0 rounded-xl border border-slate-700/80 bg-slate-900/65 p-3 sm:p-4">
        <div class="mb-3 flex items-center justify-between gap-2">
          <div>
            <span class="text-[10px] font-bold uppercase tracking-[0.16em] text-cyan-300">{label}</span>
            <h3 class="mt-1 text-sm font-semibold text-white">{periodName}</h3>
            {offset !== null && <p class="mt-0.5 text-[10px] text-slate-400">{formatExitComparisonDate(period.date, language)}</p>}
          </div>
          {bestIndex === index && <span class="rounded-full border border-emerald-700/60 bg-emerald-950/60 px-2 py-1 text-[10px] font-bold text-emerald-300">{translateText('BEST NET P&L', language)}</span>}
        </div>
        <label class="mb-1 block text-[11px] font-medium text-slate-400" for={`exitDate${index}`}>{translateText('Exit date', language)}</label>
        <input
          id={`exitDate${index}`}
          aria-label={label + ' · ' + translateText('Exit date', language)}
          type="date"
          min={today}
          max={maximumDate}
          value={period.date}
          onInput={(event) => updatePeriod(index, { date: (event.currentTarget as HTMLInputElement).value })}
          class="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 [color-scheme:dark] focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/30"
         {...nonAuthFieldProps}/>
        <label class="mb-1 mt-3 block text-[11px] font-medium text-slate-400" for={`exitPrice${index}`}>{translateText('Expected exit price', language)}</label>
        <div class="flex gap-2">
          <div class="relative min-w-0 flex-1">
            <span class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs text-slate-500">$</span>
            <input
              id={`exitPrice${index}`}
              aria-label={label + ' · ' + translateText('Expected exit price', language)}
              type="number"
              min="0.01"
              step="0.01"
              inputMode="decimal"
              value={period.price}
              placeholder="0.00"
              onInput={(event) => updatePeriod(index, { price: (event.currentTarget as HTMLInputElement).value })}
              class="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 py-2 pl-7 pr-3 text-right font-mono text-sm text-slate-100 tabular-nums focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/30"
             {...nonAuthFieldProps}/>
          </div>
          <button
            type="button"
            disabled={referencePrice === null}
            onClick={() => useReferencePrice(index)}
            class="min-h-[44px] shrink-0 rounded-lg border border-slate-700 px-3 text-[11px] font-semibold text-slate-300 hover:border-cyan-700 hover:bg-cyan-950/30 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
            title={translateText('Use the latest available quote and show its freshness and observation time; only use average entry when tracked lots are complete', language)}
          >{translateText('Use reference', language)}</button>
        </div>
        <div class="mt-3 flex flex-wrap gap-1.5" aria-label={label + ' · ' + translateText('Exit date presets', language)}>
          {PERIOD_PRESETS.map((days) => <button
            key={days}
            type="button"
            onClick={() => setPeriodOffset(index, days)}
            class={'min-h-[44px] min-w-[44px] rounded-lg border px-2.5 text-[10px] font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ' +
              (offset === days ? 'border-cyan-600 bg-cyan-950/60 text-cyan-100' : 'border-slate-700 bg-slate-950/70 text-slate-400 hover:border-slate-500 hover:text-slate-200')}
          >{formatPresetPeriod(days, language)}</button>)}
        </div>
      </section>
    );
  });

  const resultRows = displayedResult?.rows ?? [];
  const hasLiveResult = Boolean(resultData);
  const savedFallback = !hasLiveResult && Boolean(savedResult);
  const positionSummary = position
    ? `${shares.toLocaleString()} ${translateText('shares', language)} · ${referencePrice === null ? translateText('Reference price unavailable', language) : translateText('Reference', language) + ' ' + formatUSD(referencePrice)}`
    : translateText('No open position selected', language);
  const resultDates = periods.map((period) => period.date);
  const hasFeeBreakdown = ['Buy Commission', 'Sell Commission', 'Estimated Margin Interest']
    .every((label) => resultRows.some((row) => row.label === label));

  return createPortal(
    <ModalFrame
      backdropId="exitComparisonModal"
      backdropClassName="exit-comparison-backdrop fixed inset-0 z-[10000] flex items-center justify-center overflow-y-auto bg-black/80 backdrop-blur-sm"
      dialogId="exitComparisonDialog"
      dialogClassName="exit-comparison-dialog flex max-h-[calc(100dvh_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom)_-_1.5rem)] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-cyan-900/50 bg-slate-950 shadow-2xl shadow-black/60"
      dialogRef={dialogRef}
      ariaLabelledBy="exitComparisonTitle"
      ariaDescribedBy="exitComparisonDescription"
      closeRef={closeRef}
      onClose={onClose}
    >
        <p id="exitComparisonDescription" class="sr-only">{translateText('Compare two hypothetical exit periods by date and price. Results update as you edit.', language)}</p>
        <header class="flex shrink-0 items-start justify-between gap-3 border-b border-slate-800 bg-gradient-to-r from-slate-900 via-slate-900 to-cyan-950/30 px-3 py-3 sm:px-6 sm:py-4">
          <div class="min-w-0">
            <span class="text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-300">{translateText('MARKET TOOLS', language)}</span>
            <div class="mt-1 flex items-center gap-1">
              <h2 id="exitComparisonTitle" class="text-lg font-bold text-white sm:text-xl">{translateText('Compare Exits', language)}</h2>
              <InfoTooltip label={translateText('Compare Exits', language)}>{translateText('Compare two hypothetical exit periods by date and price. Results update as you edit.', language)}</InfoTooltip>
            </div>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={requestClose}
            aria-label={translateText('Close exit comparison', language)}
            class="min-h-[44px] shrink-0 rounded-lg border border-slate-700 px-3 text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
          >{translateText('Close · Esc', language)}</button>
        </header>

        <div class="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-3 py-3 sm:px-5 sm:py-4">
          <div class="exit-comparison-toolbar flex flex-col items-stretch gap-3 rounded-xl border border-slate-800 bg-slate-900/45 p-3 sm:flex-row sm:items-end sm:justify-between">
            <div class="exit-comparison-position w-full min-w-0 flex-1 sm:max-w-xs">
              <label for="exitComparisonTicker" class="mb-1 block text-[11px] font-semibold text-slate-400">{translateText('Position', language)}</label>
              <select
                id="exitComparisonTicker"
                value={ticker}
                disabled={tickers.length === 0}
                onChange={(event) => changeTicker((event.currentTarget as HTMLSelectElement).value)}
                class="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm font-semibold text-white focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/30 disabled:opacity-50"
               {...nonAuthFieldProps}>
                {tickers.map((symbol) => <option key={symbol} value={symbol}>{symbol}</option>)}
              </select>
              <p class="mt-1 text-[10px] text-slate-500">{positionSummary}</p>
              {referenceInfo && <div class="mt-1"><InfoTooltip label={translateText('Expected exit price', language)}>{referenceInfo}</InfoTooltip></div>}
            </div>
            <div class="exit-comparison-toolbar-actions flex w-full flex-wrap justify-end gap-2 sm:w-auto">
              <button type="button" onClick={swapPeriods} class="min-h-[44px] rounded-lg border border-slate-700 px-3 text-[11px] font-semibold text-slate-300 hover:border-cyan-700 hover:bg-cyan-950/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400">{translateText('Swap periods', language)}</button>
              <button type="button" onClick={resetPeriods} class="min-h-[44px] rounded-lg border border-slate-700 px-3 text-[11px] font-semibold text-slate-300 hover:border-slate-500 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400">{translateText('Reset defaults', language)}</button>
            </div>
          </div>

          {position && <BrokerScenarioCapacityNotice />}

          {tickers.length === 0 ? (
            <div class="rounded-xl border border-amber-800/50 bg-amber-950/20 p-4 text-sm text-amber-200">
              {translateText('There are no open positions with shares available to compare.', language)}
            </div>
          ) : (
            <div class="grid grid-cols-1 gap-3 md:grid-cols-2">{periodCards}</div>
          )}

          <section class="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/45">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3 py-3 sm:px-4">
              <div>
                <div class="flex items-center gap-1">
                  <h3 class="text-sm font-bold text-white">{translateText('Comparison results', language)}</h3>
                  <InfoTooltip label={translateText('Comparison results', language)}>
                    <p>{translateText('Best period is selected by the highest net P&L after modeled fees and financing.', language)}</p>
                    <p class="mt-1">{translateText('All open shares · estimated after fees and financing', language)}</p>
                  </InfoTooltip>
                </div>
              </div>
              {netDifference !== null && <div class="text-right">
                <span class="block text-[10px] uppercase tracking-wider text-slate-500">{translateText('Period B vs. Period A · net P&L', language)}</span>
                <strong class={'font-mono text-sm tabular-nums ' + (netDifference > 0 ? 'text-emerald-300' : netDifference < 0 ? 'text-rose-300' : 'text-slate-200')}>{formatSignedMoney(netDifference)}</strong>
              </div>}
            </div>

            {displayedResult ? (
              <>
                <div class="grid grid-cols-1 gap-3 p-3 sm:hidden" aria-label={translateText('Exit comparison by period', language)}>
                  {displayedResult.columns.map((column, index) => (
                    <article key={index} class="overflow-hidden rounded-xl border border-slate-700 bg-slate-950/70">
                      <header class="flex items-start justify-between gap-2 border-b border-slate-800 px-3 py-3">
                        <div class="min-w-0">
                          <p class="text-[10px] font-bold uppercase tracking-wider text-cyan-300">{index === 0 ? translateText('Period A', language) : translateText('Period B', language)}</p>
                          <h4 class="mt-1 text-sm font-semibold text-white">{formatResultColumn(column, index, hasLiveResult, offsets, resultDates, prices, language)}</h4>
                        </div>
                        {bestIndex === index && <span class="shrink-0 rounded-full border border-emerald-700/60 bg-emerald-950/60 px-2 py-1 text-[9px] font-bold text-emerald-300">{translateText('BEST NET P&L', language)}</span>}
                      </header>
                      <dl class="divide-y divide-slate-800/80 px-3">
                        {resultRows.map((row, rowIndex) => {
                          const value = row.values[index] ?? '—';
                          return (
                            <div key={row.label + rowIndex} class={'flex items-start justify-between gap-3 py-3 ' + (row.kind === 'result' ? 'bg-emerald-950/15' : row.label === 'Total Fee Friction' ? 'border-t border-amber-900/40' : '')}>
                              <dt class="min-w-0 text-[11px] font-medium text-slate-400">{translateText(row.label, language)}</dt>
                              <dd class="shrink-0 text-right">
                                <span class={'block font-mono text-xs tabular-nums ' + getScenarioValueClass(row.kind, value)}>{formatUSDDisplayValue(value)}</span>
                                {row.kind === 'balance' && getBalanceCaption(value, language) && <span class="mt-0.5 block text-[9px] text-slate-400">{getBalanceCaption(value, language)}</span>}
                              </dd>
                            </div>
                          );
                        })}
                      </dl>
                    </article>
                  ))}
                </div>
                <div class="hidden overflow-x-auto sm:block">
                  <table class="w-full min-w-[42rem] border-collapse text-xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    <thead class="sticky top-0 z-10 bg-slate-950/95 backdrop-blur-sm"><tr class="border-b border-slate-800 text-slate-400">
                      <th scope="col" class="px-3 py-2.5 text-left font-semibold">{translateText('Metric', language)}</th>
                      {displayedResult.columns.map((column, index) => <th key={index} scope="col" class={'px-3 py-2.5 text-right font-semibold ' + (bestIndex === index ? 'text-emerald-300' : 'text-cyan-200')}>
                        {index === 0 ? translateText('Period A', language) : translateText('Period B', language)}
                        <span class="mt-1 block whitespace-normal text-[10px] font-normal text-slate-500">{formatResultColumn(column, index, hasLiveResult, offsets, resultDates, prices, language)}</span>
                        {bestIndex === index && <span class="mt-1 inline-block rounded-full border border-emerald-800/60 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">{translateText('BEST NET P&L', language)}</span>}
                      </th>)}
                    </tr></thead>
                    <tbody>
                      {resultRows.map((row, rowIndex) => <tr key={row.label + rowIndex} class={
                        row.kind === 'result' ? 'border-b border-emerald-900/50 bg-emerald-950/20 font-semibold text-emerald-200' :
                        row.kind === 'balance' ? 'border-b border-cyan-900/40 bg-cyan-950/20 text-cyan-100' :
                        row.label === 'Total Fee Friction' ? 'border-b border-amber-900/40 bg-amber-950/10 text-slate-100' :
                        'border-b border-slate-800/70 text-slate-300'
                      }>
                        <th scope="row" class="px-3 py-3 text-left font-medium">{translateText(row.label, language)}</th>
                        {row.values.slice(0, 2).map((value, index) => <td key={index} class="px-3 py-3 text-right font-mono whitespace-nowrap">
                          <span class={'block tabular-nums ' + getScenarioValueClass(row.kind, value)}>{formatUSDDisplayValue(value)}</span>
                          {row.kind === 'balance' && getBalanceCaption(value, language) && <span class="mt-0.5 block text-[9px] text-slate-400">{getBalanceCaption(value, language)}</span>}
                        </td>)}
                      </tr>)}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div class="p-4 text-sm text-slate-400">
                {preview?.type === 'err'
                  ? translateText(preview.text, language)
                  : translateText('Enter a valid positive price and exit date for both periods to calculate the comparison.', language)}
              </div>
            )}
            {savedFallback && <p class="border-t border-amber-900/50 bg-amber-950/20 px-3 py-2 text-[11px] text-amber-200">{translateText('This is the last saved estimate. Current inputs or portfolio data do not support a fresh calculation.', language)}</p>}
            {savedFallback && !hasFeeBreakdown && <p class="border-t border-amber-900/50 px-3 py-2 text-[10px] text-amber-200">{translateText('Fee breakdown is unavailable for this older saved estimate. Recalculate to see the component costs.', language)}</p>}
          </section>

          <div class="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
            <InfoTooltip label={translateText('Last saved', language)}>
              {translateText('Inputs and latest results are saved automatically in this browser for this account.', language)}
            </InfoTooltip>
            {lastSavedAt !== null && <p>{translateText('Last saved', language)} · {formatSavedTime(lastSavedAt, language)}</p>}
          </div>
          <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-800 pt-2 text-[10px] text-slate-400">
            <span class="flex items-center gap-1 font-semibold">
              <InfoTooltip label={translateText('Estimate assumptions', language)}>
                <p>{translateText('Estimate only · no broker order is submitted', language)}.</p>
                <p class="mt-1">{translateText('The model uses your saved shares, cost basis, commission settings, account balance and estimated margin interest. Future prices are assumptions; nothing is changed and no broker order is submitted.', language)}</p>
              </InfoTooltip>
            </span>
            <span class="flex items-center gap-1">{translateText('Projected cash/debt balance', language)}
              <InfoTooltip label={translateText('Projected cash/debt balance', language)}>{translateText('This is not portfolio equity; negative values represent remaining margin debt.', language)}</InfoTooltip>
            </span>
          </div>
        </div>
      </ModalFrame>,
    document.body
  );
}
