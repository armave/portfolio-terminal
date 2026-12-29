import { proxyFetch } from './api';
import {
  normalizeHistoricalFxRateBatch,
  type HistoricalFxRateBatch,
  type HistoricalFxRateRequest
} from './historicalFxRateContracts';

function toUnknownRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizedRequest(request: HistoricalFxRateRequest): HistoricalFxRateRequest {
  const baseCurrency = typeof request.baseCurrency === 'string'
    ? request.baseCurrency.trim().toUpperCase()
    : '';
  const currencies = Array.isArray(request.currencies)
    ? request.currencies.map((currency) =>
        typeof currency === 'string' ? currency.trim().toUpperCase() : ''
      )
    : [];
  const requestedDate = typeof request.requestedDate === 'string' ? request.requestedDate.trim() : '';
  const source = request.source == null || request.source === ''
    ? undefined
    : String(request.source).trim().toUpperCase();
  const date = new Date(requestedDate + 'T00:00:00.000Z');
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) &&
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === requestedDate;
  if (!/^[A-Z]{3}$/.test(baseCurrency) || !validDate ||
      currencies.length < 1 || currencies.length > 20 ||
      currencies.some((currency) => !/^[A-Z]{3}$/.test(currency) || currency === baseCurrency) ||
      new Set(currencies).size !== currencies.length ||
      (source !== undefined && !/^[A-Z0-9_-]{1,24}$/.test(source))) {
    throw new Error('Provide a valid base currency, up to 20 distinct quote currencies, an exact date, and an optional source code.');
  }
  return { baseCurrency, currencies, requestedDate, ...(source ? { source } : {}) };
}

/** Read-only daily reference adapter. Never converts or consolidates portfolio values. */
export async function fetchTradeNetHistoricalFxRates(
  request: HistoricalFxRateRequest,
  options: { signal?: AbortSignal } = {}
): Promise<HistoricalFxRateBatch> {
  const normalized = normalizedRequest(request);
  const payload = await proxyFetch('freedom-fx-rates', {
    baseCurrency: normalized.baseCurrency,
    currencies: normalized.currencies.join(','),
    date: normalized.requestedDate,
    ...(normalized.source ? { source: normalized.source } : {})
  }, options.signal ? { signal: options.signal } : {});

  const payloadRecord = toUnknownRecord(payload);
  if (payloadRecord?.ok !== true || payloadRecord.provider !== 'Freedom TradeNet') {
    throw new Error(typeof payloadRecord?.error === 'string' ? payloadRecord.error : 'TradeNet returned an invalid historical FX response.');
  }
  const batch = normalizeHistoricalFxRateBatch(payloadRecord.data, normalized);
  if (!batch) throw new Error('TradeNet historical FX response did not match the requested pair, date, or provenance contract.');
  return { ...batch, cacheHit: payloadRecord.cached === true, archived: payloadRecord.archived === true };
}
