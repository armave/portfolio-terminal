import { fetchLivePriceFromProviders } from './quoteProvider';
import type { QuoteDetails } from '../types/portfolio';

export type RecordTrackedPrice = (
  ticker: string,
  price: number,
  sourceName: string,
  updatedAt?: number | null,
  quoteDetails?: QuoteDetails,
  requestStartedAt?: number
) => boolean;

const QUOTE_REFRESH_CONCURRENCY = 4;
export const QUOTE_SNAPSHOT_SUCCESS_TTL_MS = 60_000;
/** A short deduplication window while REST is the active quote transport. */
export const QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS = 1_000;
const QUOTE_SNAPSHOT_FAILURE_COOLDOWN_MS = 30_000;
const MAX_QUOTE_SNAPSHOT_ENTRIES = 1_000;

interface QuoteSnapshotCacheEntry {
  outcome: 'success' | 'failure';
  expiresAt: number;
}

type QuoteProviderResult = Awaited<ReturnType<typeof fetchLivePriceFromProviders>> | null;

// Snapshot suppression is scoped to both account session and ticker. Failed
// attempts cool down briefly rather than becoming permanent page-lifetime misses.
const quoteSnapshotCache = new Map<string, QuoteSnapshotCacheEntry>();
const quoteSnapshotRequests = new Map<string, {
  promise: Promise<QuoteProviderResult>;
  force: boolean;
}>();

export interface TrackedQuoteRefreshResult {
  updatedCount: number;
  skipped: boolean;
}

/** Reset quote snapshot guards when the application explicitly clears request caches. */
export function clearTrackedQuoteSnapshotCache(): void {
  quoteSnapshotCache.clear();
  quoteSnapshotRequests.clear();
}

/**
 * Fetch bounded REST bootstrap snapshots. Successful outcomes briefly suppress
 * redundant scheduled reads while the persistent q stream owns live updates.
 * Failed/malformed outcomes become eligible again after a bounded cooldown.
 * Explicit refresh bypasses both cache outcomes and still coalesces in-flight
 * work for the same authenticated session and ticker.
 */
export async function refreshTrackedQuotes(
  tickers: string[],
  requestStartedAt: number,
  recordTrackedPrice: RecordTrackedPrice,
  force = false,
  sessionKey = '',
  now: () => number = Date.now,
  successTtlMs = QUOTE_SNAPSHOT_SUCCESS_TTL_MS
): Promise<TrackedQuoteRefreshResult> {
  const requestedTickers = [...new Set(
    tickers.map((ticker) => ticker.trim().toUpperCase()).filter(Boolean)
  )];
  if (requestedTickers.length === 0) return { updatedCount: 0, skipped: true };

  const timestamp = now();
  const effectiveSuccessTtlMs = Number.isFinite(successTtlMs)
    ? Math.max(0, successTtlMs)
    : QUOTE_SNAPSHOT_SUCCESS_TTL_MS;
  const tickersToFetch = requestedTickers.filter((ticker) => {
    const key = JSON.stringify([sessionKey, ticker]);
    const cached = quoteSnapshotCache.get(key);
    // A cache created while q was healthy must not keep its longer TTL when
    // the stream later drops and REST becomes the active quote transport.
    const successCacheExceedsCurrentPolicy = cached?.outcome === 'success' &&
      cached.expiresAt > timestamp + effectiveSuccessTtlMs;
    return force || !cached || cached.expiresAt <= timestamp || successCacheExceedsCurrentPolicy;
  });
  if (tickersToFetch.length === 0) return { updatedCount: 0, skipped: true };

  const results = new Array<QuoteProviderResult>(tickersToFetch.length);
  let nextIndex = 0;
  const workerCount = Math.min(QUOTE_REFRESH_CONCURRENCY, tickersToFetch.length);

  const fetchOne = async (ticker: string): Promise<QuoteProviderResult> => {
    const key = JSON.stringify([sessionKey, ticker]);
    const existing = quoteSnapshotRequests.get(key);
    if (existing) {
      // A foreground/manual refresh must not inherit an older automatic
      // bootstrap request. Wait for the weaker request to settle, then start
      // (or coalesce with) the stronger fresh request.
      if (!force || existing.force) return existing.promise;
      await existing.promise;
      return fetchOne(ticker);
    }

    let request!: Promise<QuoteProviderResult>;
    request = (async () => {
      try {
        // A managed persistent q stream owns live updates; this is one REST
        // bootstrap snapshot, not a second one-shot WebSocket subscription.
        const result = await fetchLivePriceFromProviders(
          ticker,
          requestStartedAt,
          force,
          { preferRestSnapshot: true }
        );
        if (result && result.price !== null && Number.isFinite(result.price) && result.price > 0) {
          quoteSnapshotCache.set(key, {
            outcome: 'success',
            expiresAt: now() + effectiveSuccessTtlMs
          });
          return result;
        }
      } catch {
        // An individual ticker/provider failure must not discard valid results
        // for other symbols in this same bounded batch.
      }

      quoteSnapshotCache.set(key, {
        outcome: 'failure',
        expiresAt: now() + QUOTE_SNAPSHOT_FAILURE_COOLDOWN_MS
      });
      return null;
    })();
    const entry = { promise: request, force };
    quoteSnapshotRequests.set(key, entry);
    try {
      return await request;
    } finally {
      if (quoteSnapshotRequests.get(key) === entry) quoteSnapshotRequests.delete(key);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < tickersToFetch.length) {
      const index = nextIndex++;
      results[index] = await fetchOne(tickersToFetch[index]);
    }
  }));

  // Bound retained outcomes when a watchlist is changed repeatedly.
  while (quoteSnapshotCache.size > MAX_QUOTE_SNAPSHOT_ENTRIES) {
    const oldestKey = quoteSnapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    quoteSnapshotCache.delete(oldestKey);
  }

  let updatedCount = 0;
  for (let index = 0; index < tickersToFetch.length; index++) {
    const ticker = tickersToFetch[index];
    const result = results[index];
    if (!result || result.price === null || !Number.isFinite(result.price) || result.price <= 0) continue;

    if (recordTrackedPrice(
      ticker,
      result.price,
      result.sourceName,
      result.updatedAt,
      result.quoteDetails ?? undefined,
      result.requestStartedAt ?? requestStartedAt
    )) {
      updatedCount++;
    }
  }

  return { updatedCount, skipped: false };
}
