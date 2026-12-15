import { fetchFreedomHistory, type FreedomQuote } from './freedomMarketData';
import { getUsEquityMarketSession, getUsEquityMarketSessionKey } from './marketSession';

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_CACHE_MS = 15 * 60 * 1000;
const UNAVAILABLE_CACHE_MS = 60 * 1000;
interface BaselineCacheEntry { expiresAt: number; promise: Promise<number | null>; }
const baselineCache = new Map<string, BaselineCacheEntry>();

function newYorkDateKey(timestamp: number): string | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  const key = value('year') + '-' + value('month') + '-' + value('day');
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null;
}

function utcDateKey(timestamp: number): string | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

/** Resolve the last exchange session before this NY trade date through the shared market calendar. */
function previousUsEquityTradingDate(sessionDate: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(sessionDate);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const cursor = new Date(Date.UTC(year, month - 1, day));
  if (cursor.toISOString().slice(0, 10) !== sessionDate) return null;

  for (let offset = 0; offset < 10; offset += 1) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const candidate = cursor.toISOString().slice(0, 10);
    // Noon UTC is always within the New York pre-market window, so the shared
    // session resolver tells us whether this date is an actual exchange day.
    const candidateSession = getUsEquityMarketSessionKey(new Date(Date.parse(candidate + 'T12:00:00.000Z')));
    if (candidateSession.startsWith(candidate + ':') && !candidateSession.endsWith(':CLOSED')) {
      return candidate;
    }
  }
  return null;
}

/** Resolve the latest active daily quote date, not the future refresh date in a CLOSED session key. */
function resolveDailySessionDate(now: number): string | null {
  const date = newYorkDateKey(now);
  if (!date) return null;
  const marketSession = getUsEquityMarketSession(new Date(now));
  const sessionKey = getUsEquityMarketSessionKey(new Date(now));
  if (marketSession !== 'CLOSED') {
    return /^([0-9]{4}-[0-9]{2}-[0-9]{2}):/.exec(sessionKey)?.[1] ?? null;
  }

  // In the 20:00–21:00 ET gap on a trading day, the last completed date is
  // still today. On a weekend or full-market holiday, use the prior exchange day.
  const noonKey = getUsEquityMarketSessionKey(new Date(Date.parse(date + 'T12:00:00.000Z')));
  if (noonKey.startsWith(date + ':') && !noonKey.endsWith(':CLOSED')) return date;
  return previousUsEquityTradingDate(date);
}

async function fetchPreviousRegularClose(symbol: string, sessionDate: string, now: number, currency?: string): Promise<number | null> {
  const previousTradingDate = previousUsEquityTradingDate(sessionDate);
  if (!previousTradingDate) return null;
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
      const date = utcDateKey(point.timestamp);
      return date === previousTradingDate && Number.isFinite(point.price) && point.price > 0;
    })
    .sort((left, right) => right.timestamp - left.timestamp);
  return eligible[0]?.price ?? null;
}

/** Replace the unverified provider baseline with the latest completed daily candle before this NY trading date. */
export async function resolveFreedomQuoteDailyBaseline(quote: FreedomQuote, now = Date.now()): Promise<FreedomQuote> {
  const sessionDate = resolveDailySessionDate(now);
  const symbol = quote.symbol.trim().toUpperCase();
  if (!sessionDate || !symbol) return { ...quote, previousClose: null, change: null, changePercent: null };
  const currency = typeof quote.currency === 'string' ? quote.currency.trim().toUpperCase() : '';
  const cacheKey = symbol + ':' + (currency || 'UNKNOWN') + ':' + sessionDate;
  let entry = baselineCache.get(cacheKey);
  if (!entry || entry.expiresAt <= now) {
    for (const [key, cached] of baselineCache) {
      if (cached.expiresAt <= now) baselineCache.delete(key);
    }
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
