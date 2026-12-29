import { classifyCashflow } from '../cashflowClassification';
import type { HistoricalFxRateBatch } from '../../services/historicalFxRateContracts';
import type { PortfolioState } from '../../types/portfolio';
import type { PortfolioTransactionEvent } from '../../types/portfolioTransaction';

export interface PerformanceHistoricalFxRequest {
  baseCurrency: 'USD';
  currencies: string[];
  requestedDate: string;
}

export type PerformanceHistoricalFxConverter = (
  amount: number,
  sourceCurrency: string,
  effectiveAt: number
) => number | null;

type CashflowRow = NonNullable<PortfolioState['cashflows']>[number];

const SUPPORTED_INCOME_COST_CATEGORIES = new Set([
  'dividend', 'interest_income', 'commission', 'fee', 'tax', 'margin_interest'
]);

function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const timestamp = typeof value === 'number' && parsed < 1e12 ? parsed * 1000 : parsed;
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
}

/** The date-only reference request uses the source event's UTC calendar date. */
export function getPerformanceHistoricalFxDate(timestamp: number): string | null {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !Number.isFinite(new Date(timestamp).getTime())) {
    return null;
  }
  return new Date(timestamp).toISOString().slice(0, 10);
}

function journalCashflowCategory(event: PortfolioTransactionEvent): string | null {
  return event.cashflowCategory ?? (
    event.type === 'dividend' ? 'dividend' :
    event.type === 'interest.income' ? 'interest_income' :
    event.type === 'margin.interest' ? 'margin_interest' :
    event.type === 'fee' ? 'fee' : null
  );
}

export function collectPerformanceHistoricalFxRequests(
  events: readonly PortfolioTransactionEvent[],
  cashflows: readonly CashflowRow[],
  startAt: number,
  endAt: number,
  includeTradeAttribution: boolean
): PerformanceHistoricalFxRequest[] {
  const byDate = new Map<string, Set<string>>();
  const add = (currencyValue: unknown, timestamp: number) => {
    const currency = normalizeCurrency(currencyValue);
    if (!currency || currency === 'USD') return;
    const date = getPerformanceHistoricalFxDate(timestamp);
    if (!date) return;
    const currencies = byDate.get(date) || new Set<string>();
    currencies.add(currency);
    byDate.set(date, currencies);
  };

  for (const event of events) {
    if (!event || !Number.isSafeInteger(event.effectiveAt) ||
        event.effectiveAt <= startAt || event.effectiveAt > endAt) continue;
    const category = journalCashflowCategory(event);
    const isCashFlow = event.type === 'cash.deposit' || event.type === 'cash.withdrawal' ||
      (category !== null && SUPPORTED_INCOME_COST_CATEGORIES.has(category));
    const isTrade = includeTradeAttribution &&
      ['trade.buy', 'trade.sell', 'cash-holding.sell'].includes(event.type);
    if (!isCashFlow && !isTrade) continue;
    add(event.currency, event.effectiveAt);
    if (isTrade && event.feeCurrency !== undefined && event.fees !== undefined) {
      add(event.feeCurrency, event.effectiveAt);
    }
  }

  for (const row of cashflows) {
    const timestamp = parseTimestamp(row.date);
    if (timestamp === null || timestamp <= startAt || timestamp > endAt) continue;
    const classification = classifyCashflow({
      type: row.type,
      description: row.description,
      raw: row.raw || {}
    });
    if (!SUPPORTED_INCOME_COST_CATEGORIES.has(classification.category)) continue;
    add(row.currency, timestamp);
  }

  const requests: PerformanceHistoricalFxRequest[] = [];
  for (const [requestedDate, currencies] of [...byDate.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const sortedCurrencies = [...currencies].sort();
    for (let index = 0; index < sortedCurrencies.length; index += 20) {
      requests.push({
        baseCurrency: 'USD',
        currencies: sortedCurrencies.slice(index, index + 20),
        requestedDate
      });
    }
  }
  return requests;
}

function isExactSameDateRate(batch: HistoricalFxRateBatch, date: string, currency: string): boolean {
  if (batch.provider !== 'TRADENET' || batch.baseCurrency !== 'USD' ||
      batch.requestedDate !== date) return false;
  return batch.rates.some(rate =>
    rate.baseCurrency === 'USD' &&
    rate.quoteCurrency === currency &&
    rate.direction === 'BASE_TO_QUOTE' &&
    rate.requestedDate === date &&
    rate.effectiveDate === date &&
    typeof rate.rate === 'number' && Number.isFinite(rate.rate) && rate.rate > 0 &&
    rate.status === 'available' &&
    rate.quality === 'complete' &&
    rate.freshness === 'same-date' &&
    rate.carriedForward === false &&
    Array.isArray(rate.sources) && rate.sources.length > 0 &&
    rate.sources.every(source => typeof source === 'string' && /^[A-Z0-9_-]{1,24}$/.test(source)) &&
    Array.isArray(rate.sourceTitles) && rate.sourceTitles.length === rate.sources.length &&
    rate.sourceTitles.every(title => typeof title === 'string' && title.trim().length > 0)
  );
}

function findExactRate(
  batches: readonly HistoricalFxRateBatch[],
  date: string,
  currency: string
): number | null {
  const matching = batches.flatMap(batch => {
    if (!isExactSameDateRate(batch, date, currency)) return [];
    const rate = batch.rates.find(row => row.quoteCurrency === currency);
    return rate && typeof rate.rate === 'number' ? [rate] : [];
  });
  if (matching.length === 0) return null;
  const first = matching[0];
  const firstSources = [...first.sources].sort().join('|');
  const firstTitles = [...first.sourceTitles].sort().join('|');
  const consistent = matching.every(rate =>
    Math.abs(rate.rate! - first.rate!) <= Math.max(1e-12, Math.abs(first.rate!) * 1e-10) &&
    rate.effectiveDate === first.effectiveDate &&
    [...rate.sources].sort().join('|') === firstSources &&
    [...rate.sourceTitles].sort().join('|') === firstTitles
  );
  return consistent ? first.rate! : null;
}

export function getMissingPerformanceHistoricalFxRequests(
  required: readonly PerformanceHistoricalFxRequest[],
  batches: readonly HistoricalFxRateBatch[]
): PerformanceHistoricalFxRequest[] {
  return required.flatMap(request => {
    const currencies = request.currencies.filter(currency =>
      findExactRate(batches, request.requestedDate, currency) === null
    );
    return currencies.length > 0 ? [{ ...request, currencies }] : [];
  });
}

/** Convert quote-currency units into USD using USD -> quote BASE_TO_QUOTE rates. */
export function createPerformanceHistoricalFxConverter(
  batches: readonly HistoricalFxRateBatch[]
): PerformanceHistoricalFxConverter {
  return (amount, sourceCurrency, effectiveAt) => {
    if (!Number.isFinite(amount)) return null;
    const currency = normalizeCurrency(sourceCurrency);
    if (!currency) return null;
    if (currency === 'USD' || amount === 0) return amount;
    const date = getPerformanceHistoricalFxDate(effectiveAt);
    if (!date) return null;
    const usdToQuoteRate = findExactRate(batches, date, currency);
    if (usdToQuoteRate === null) return null;
    const converted = amount / usdToQuoteRate;
    return Number.isFinite(converted) ? converted : null;
  };
}
