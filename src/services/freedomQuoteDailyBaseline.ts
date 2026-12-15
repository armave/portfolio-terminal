import { fetchFreedomHistory, type FreedomQuote } from './freedomMarketData';
import { getUsEquityMarketSessionKey } from './marketSession';

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_CACHE_MS = 15 * 60 * 1000;
const UNAVAILABLE_CACHE_MS = 60 * 1000;
interface BaselineCacheEntry { expiresAt: number; promise: Promise<number | null>; }
const baselineCache = new Map<string, BaselineCacheEntry>();

function newYorkDateKey(timestamp: number): string | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(timestamp));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  const key = value('year') + '-' + value('month') + '-' + value('day');
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null;
}

async function fetchPreviousRegularClose(symbol: string, sessionDate: string, now: number, currency?: string): Promise<number | null> {
  const history = await fetchFreedomHistory(symbol, {
    startAt: now - 10 * DAY_MS,
    endAt: now,
    force: true,
    ...(currency ? { currency } : {})
  });
  // A partial candle set is not sufficient evidence for a daily close: fail closed.
  if (history.quality !== 'complete' || history.points.length === 0) return null;
  const eligible = history.points
    .filter(point => {
      const date = newYorkDateKey(point.timestamp);
      return date !== null && date < sessionDate && Number.isFinite(point.price) && point.price > 0;
    })
    .sort((left, right) => right.timestamp - left.timestamp);
  return eligible[0]?.price ?? null;
}

/** Replace the unverified provider baseline with the latest completed daily candle before this NY trading date. */
export async function resolveFreedomQuoteDailyBaseline(quote: FreedomQuote, now = Date.now()): Promise<FreedomQuote> {
  const sessionKey = getUsEquityMarketSessionKey(new Date(now));
  const sessionDate = /^([0-9]{4}-[0-9]{2}-[0-9]{2}):/.exec(sessionKey)?.[1];
  const symbol = quote.symbol.trim().toUpperCase();
  if (!sessionDate || !symbol) return { ...quote, previousClose: null, change: null, changePercent: null };
  const currency = typeof quote.currency === 'string' ? quote.currency.trim().toUpperCase() : '';
  const cacheKey = symbol + ':' + (currency || 'UNKNOWN') + ':' + sessionDate;
  let entry = baselineCache.get(cacheKey);
  if (!entry || entry.expiresAt <= now) {
    const promise = fetchPreviousRegularClose(symbol, sessionDate, now, currency || undefined).catch(() => null);
    entry = { expiresAt: now + VALID_CACHE_MS, promise };
    baselineCache.set(cacheKey, entry);
    void promise.then(value => {
      const current = baselineCache.get(cacheKey);
      if (current?.promise === promise && value === null) current.expiresAt = Date.now() + UNAVAILABLE_CACHE_MS;
    });
  }
  const previousClose = await entry.promise;
  if (previousClose === null || !Number.isFinite(previousClose) || previousClose <= 0) {
    return { ...quote, previousClose: null, change: null, changePercent: null };
  }
  const change = quote.price - previousClose;
  return { ...quote, previousClose, change, changePercent: (change / previousClose) * 100 };
}

/** Clears the in-memory cache for isolated deterministic tests. */
export function resetFreedomQuoteDailyBaselineCache(): void { baselineCache.clear(); }
