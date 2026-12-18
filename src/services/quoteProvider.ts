import { logSafeDiagnostic } from './safeDiagnostics';
import { fetchYahooQuoteData, fetchFallbackQuote } from './api';
import { fetchFreedomQuote, fetchFreedomQuoteWebSocket } from './freedomMarketData';
import { resolveMarketSessionPrice } from '../domain/quotes';
import type { QuoteDetails } from '../types/portfolio';
import { normalizeMarketQuoteObservation, type MarketDelayClass } from './marketDataContracts';
import { marketDataProviderHealth } from './marketDataProviderHealth';

function usableQuoteNumber(value: unknown): number | null {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Time-anchored and monotonic, including requests started in the same millisecond.
// Anchoring to epoch time keeps persisted ordering comparable after ordinary reloads.
let lastQuoteRequestSequence = 0;
export function nextLiveQuoteRequestSequence(): number {
  lastQuoteRequestSequence = Math.max(Date.now() * 1000, lastQuoteRequestSequence + 1);
  return lastQuoteRequestSequence;
}

async function fetchFallbackPrice(symbol: string, force = false) {
  for (const provider of ['finnhub', 'twelvedata'] as const) {
    if (!marketDataProviderHealth.canAttempt(provider, Date.now(), symbol)) continue;
    try {
      const fallback = force
        ? await fetchFallbackQuote(symbol, provider, true)
        : await fetchFallbackQuote(symbol, provider);
      if (!fallback || !Number.isFinite(fallback.price) || fallback.price <= 0) {
        throw new Error('Provider returned an invalid fallback quote.');
      }
      marketDataProviderHealth.recordSuccess(provider, Date.now(), symbol);
      return {
        price: fallback.price,
        sourceName: fallback.sourceName,
        quoteDetails: withMarketMetadata({
          // These providers do not reliably return a market-session label or
          // source observation timestamp. Do not present a fallback as live.
          marketState: 'UNKNOWN' as const,
          freshness: 'unknown' as const,
          receivedAt: Date.now(),
          price: fallback.price,
          ...(typeof fallback.previousClose === 'number' && Number.isFinite(fallback.previousClose) && fallback.previousClose > 0
            ? { previousClose: fallback.previousClose }
            : {}),
          ...(typeof fallback.change === 'number' && Number.isFinite(fallback.change)
            ? { change: fallback.change }
            : {}),
          ...(typeof fallback.changePercent === 'number' && Number.isFinite(fallback.changePercent)
            ? { changePercent: fallback.changePercent }
            : {})
        }, {
          symbol,
          provider: fallback.sourceName,
          price: fallback.price,
          receivedAt: Date.now(),
          delayClass: 'unknown',
          requestSequence: 0
        })
      };
    } catch (error: unknown) {
      marketDataProviderHealth.recordFailure(provider, Date.now(), symbol);
      logSafeDiagnostic('warn', 'market-data', error);
    }
  }
  return null;
}

export interface QuoteProvenance {
  freshness: 'fresh' | 'stale' | 'delayed' | 'unknown';
  sourceTimestamp?: number;
}

interface QuoteMarketMetadataInput {
  symbol: string;
  provider: string;
  price: number;
  observedAt?: number | null;
  receivedAt: number;
  currency?: unknown;
  exchange?: unknown;
  assetType?: unknown;
  marketSession?: string;
  delayClass: MarketDelayClass;
  cacheStatus?: 'network' | 'fresh-cache' | 'stale-fallback';
  requestSequence: number;
}

/** Adds validated market provenance without changing the legacy quote result contract. */
function withMarketMetadata(
  details: QuoteDetails,
  input: QuoteMarketMetadataInput
): QuoteDetails {
  const result = normalizeMarketQuoteObservation({
    symbol: input.symbol,
    price: input.price,
    provider: input.provider,
    observedAt: input.observedAt ?? undefined,
    receivedAt: input.receivedAt,
    currency: input.currency,
    exchange: input.exchange,
    assetType: input.assetType,
    session: input.marketSession,
    delayClass: input.delayClass,
    requestSequence: input.requestSequence
  });
  const observation = result.observation;
  if (!observation) return details;
  return {
    ...details,
    provider: observation.provider,
    instrumentId: observation.instrument.id,
    ...(observation.instrument.exchange ? { exchange: observation.instrument.exchange } : {}),
    ...(observation.instrument.quoteCurrency ? { currency: observation.instrument.quoteCurrency } : {}),
    assetType: observation.instrument.assetType,
    marketSession: observation.session,
    delayClass: observation.delayClass,
    dataQuality: observation.quality,
    freshness: observation.freshness,
    ...(input.cacheStatus ? { cacheStatus: input.cacheStatus } : {}),
    sourceTimestamp: observation.observedAt ?? undefined,
    receivedAt: observation.receivedAt
  };
}

/**
 * Classifies a provider observation timestamp independently from the time the
 * browser received it. Yahoo market-data timestamps are Unix seconds.
 */
function resolveQuoteProvenance(
  marketState: string | undefined,
  sourceTimeSeconds: unknown,
  now = Date.now()
): QuoteProvenance {
  const seconds = Number(sourceTimeSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return { freshness: 'unknown' as const, sourceTimestamp: undefined };
  }

  const sourceTimestamp = seconds * 1000;
  const ageMs = now - sourceTimestamp;
  if (ageMs < 0) return { freshness: 'stale' as const, sourceTimestamp };
  if (ageMs > 5 * 60 * 1000) {
    // A closed-market quote can still be the valid last published close, but
    // must not be described as a live quote.
    return { freshness: marketState === 'CLOSED' ? 'delayed' as const : 'stale' as const, sourceTimestamp };
  }
  return { freshness: 'fresh' as const, sourceTimestamp };
}

export interface FetchLivePriceOptions {
  /** Use a REST bootstrap snapshot when the persistent q WebSocket is already responsible for live updates. */
  preferRestSnapshot?: boolean;
  /** Cancel obsolete one-shot quote work without recording a provider failure or launching a fallback. */
  signal?: AbortSignal;
}

function createQuoteAbortError(signal?: AbortSignal): Error {
  if (signal?.reason && typeof signal.reason === 'object' &&
      (signal.reason as { name?: unknown }).name === 'AbortError') {
    return signal.reason as Error;
  }
  const error = new Error(signal?.reason instanceof Error ? signal.reason.message : 'Quote request aborted.');
  error.name = 'AbortError';
  return error;
}

function throwIfQuoteAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createQuoteAbortError(signal);
}

function isQuoteAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' &&
    (error as { name?: unknown }).name === 'AbortError');
}

export async function fetchLivePriceFromProviders(
  symbol: string,
  requestStartedAt = Date.now(),
  force = false,
  options: FetchLivePriceOptions = {}
) {
  throwIfQuoteAborted(options.signal);
  const requestSequence = nextLiveQuoteRequestSequence();
  symbol = symbol.trim().toUpperCase();
  let price: number | null = null;
  let sourceName = "";
  let quoteDetails: QuoteDetails | null = null;
  let freedomQuote: Awaited<ReturnType<typeof fetchFreedomQuote>> | null = null;
  let freedomTransport: 'websocket' | 'rest' | null = null;

  // TradeNet q is authoritative when it returns a valid quote. Do not launch
  // Yahoo in parallel: that was creating a redundant REST quote on every load.
  // The Freedom REST quote is requested only when the q snapshot fails.
  if (!options.preferRestSnapshot && marketDataProviderHealth.canAttempt('FREEDOM_WEBSOCKET', Date.now(), symbol)) {
    try {
      freedomQuote = options.signal
        ? await fetchFreedomQuoteWebSocket(symbol, options.signal)
        : await fetchFreedomQuoteWebSocket(symbol);
      throwIfQuoteAborted(options.signal);
      if (!freedomQuote || !Number.isFinite(freedomQuote.price) || freedomQuote.price <= 0) {
        throw new Error('Freedom WebSocket returned an invalid quote.');
      }
      freedomTransport = 'websocket';
      marketDataProviderHealth.recordSuccess('FREEDOM_WEBSOCKET', Date.now(), symbol);
    } catch (websocketError) {
      if (options.signal?.aborted || isQuoteAbortError(websocketError)) {
        throw createQuoteAbortError(options.signal);
      }
      marketDataProviderHealth.recordFailure('FREEDOM_WEBSOCKET', Date.now(), symbol);
      logSafeDiagnostic('warn', 'market-data', websocketError);
    }
  }

  // During app bootstrap, a separate persistent q WebSocket already owns
  // live updates. Use a single REST quote snapshot while that socket connects,
  // rather than opening a second one-shot TradeNet WebSocket for the same symbols.
  // Outside that managed-stream path, REST remains the fallback for a failed q snapshot.
  if (!freedomQuote && marketDataProviderHealth.canAttempt('FREEDOM_REST', Date.now(), symbol)) {
    try {
      freedomQuote = options.signal
        ? await fetchFreedomQuote(symbol, true, options.signal)
        : await fetchFreedomQuote(symbol, true);
      throwIfQuoteAborted(options.signal);
      if (!freedomQuote || !Number.isFinite(freedomQuote.price) || freedomQuote.price <= 0) {
        throw new Error('Freedom REST returned an invalid quote.');
      }
      freedomTransport = 'rest';
      marketDataProviderHealth.recordSuccess('FREEDOM_REST', Date.now(), symbol);
    } catch (restError) {
      if (options.signal?.aborted || isQuoteAbortError(restError)) {
        throw createQuoteAbortError(options.signal);
      }
      marketDataProviderHealth.recordFailure('FREEDOM_REST', Date.now(), symbol);
      logSafeDiagnostic('warn', 'market-data', restError);
    }
  }

  if (freedomQuote && Number.isFinite(freedomQuote.price) && freedomQuote.price > 0) {
    const freedomAge = freedomQuote.sourceTimestamp === null
      ? null
      : Date.now() - freedomQuote.sourceTimestamp;
    const freedomFreshness = freedomAge === null ? 'unknown' as const
      : freedomAge < 0 ? 'stale' as const
        : freedomAge > 5 * 60 * 1000 ? 'stale' as const : 'fresh' as const;

    price = freedomQuote.price;
    sourceName = 'Freedom TradeNet';
    const receivedAt = Date.now();
    const marketState = freedomQuote.marketState || 'UNKNOWN';
    const delayClass: MarketDelayClass = freedomQuote.sourceTimestamp === null
      ? 'unknown'
      : marketState === 'CLOSED' && freedomFreshness === 'stale' ? 'delayed' : 'live';
    quoteDetails = withMarketMetadata({
      marketState,
      freshness: freedomFreshness,
      sourceTimestamp: freedomQuote.sourceTimestamp ?? undefined,
      transport: freedomTransport,
      receivedAt,
      requestSequence,
      requestStartedAt,
      price: freedomQuote.price,
      ...(typeof freedomQuote.previousClose === 'number' && Number.isFinite(freedomQuote.previousClose) && freedomQuote.previousClose > 0
        ? { previousClose: freedomQuote.previousClose }
        : {}),
      ...(freedomQuote.bid !== null && freedomQuote.bid !== undefined ? { bid: freedomQuote.bid } : {}),
      ...(freedomQuote.ask !== null && freedomQuote.ask !== undefined ? { ask: freedomQuote.ask } : {}),
      ...(freedomQuote.volume !== null && freedomQuote.volume !== undefined ? { volume: freedomQuote.volume } : {}),
      ...(freedomQuote.volumeValue !== null && freedomQuote.volumeValue !== undefined ? { volumeValue: freedomQuote.volumeValue } : {}),
      ...(freedomQuote.lastTradeTime ? { lastTradeTime: freedomQuote.lastTradeTime } : {}),
      ...(freedomQuote.utcOffset !== null && freedomQuote.utcOffset !== undefined ? { utcOffset: freedomQuote.utcOffset } : {}),
      ...(freedomQuote.serverTime ? { serverTime: freedomQuote.serverTime } : {}),
      ...(typeof freedomQuote.change === 'number' && Number.isFinite(freedomQuote.change)
        ? { change: freedomQuote.change }
        : {}),
      ...(typeof freedomQuote.changePercent === 'number' && Number.isFinite(freedomQuote.changePercent)
        ? { changePercent: freedomQuote.changePercent }
        : {}),
    }, {
      symbol,
      provider: sourceName,
      price: freedomQuote.price,
      observedAt: freedomQuote.sourceTimestamp,
      receivedAt,
      currency: freedomQuote.currency,
      exchange: symbol.includes('.') ? undefined : 'US',
      marketSession: marketState,
      delayClass,
      requestSequence
    });
  }

  // Only if both authenticated TradeNet paths failed do we try the external
  // Yahoo quote endpoint, followed by Finnhub/Twelve Data. These are true
  // fallbacks now, not parallel requests competing with a successful q event.
  throwIfQuoteAborted(options.signal);
  if (price === null && marketDataProviderHealth.canAttempt('YAHOO', Date.now(), symbol)) {
    try {
      const data = force
        ? await fetchYahooQuoteData(symbol, true)
        : await fetchYahooQuoteData(symbol);
      throwIfQuoteAborted(options.signal);
      if (data?.price && typeof data.price === 'object') {
        const regularPrice = data.price.current ?? data.price.regularMarketPrice ?? data.regularMarketPrice;
        const prevClose = data.price.previousClose ??
          data.price.regularMarketPreviousClose ??
          data.regularMarketPreviousClose;
        const marketState = data.price.marketState;
        const current = resolveMarketSessionPrice({
          regularPrice,
          preMarketPrice: data.price.preMarketPrice,
          postMarketPrice: data.price.postMarketPrice,
          marketState
        });

        if (current !== null && current > 0) {
          marketDataProviderHealth.recordSuccess('YAHOO', Date.now(), symbol);
          price = current;
          sourceName = 'Yahoo';
          const change = usableQuoteNumber(
            data.price.change ?? data.price.regularMarketChange ?? data.regularMarketChange
          );
          const previousClose = usableQuoteNumber(prevClose);
          const hasPreviousClose = previousClose !== null && previousClose > 0;
          const changePercent = usableQuoteNumber(
            data.price.changePercent ??
            data.price.regularMarketChangePercent ??
            data.regularMarketChangePercent
          );
          const sourceTime = marketState === 'PRE'
            ? (data.price.preMarketTime ?? data.price.regularMarketTime)
            : marketState === 'POST'
              ? (data.price.postMarketTime ?? data.price.regularMarketTime)
              : data.price.regularMarketTime;
          const provenance = resolveQuoteProvenance(marketState, sourceTime);
          const receivedAt = Date.now();
          const delayClass: MarketDelayClass = provenance.freshness === 'delayed'
            ? 'delayed'
            : provenance.freshness === 'fresh' || provenance.freshness === 'stale' ? 'live' : 'unknown';
          quoteDetails = withMarketMetadata({
            marketState,
            ...provenance,
            receivedAt,
            requestSequence,
            requestStartedAt,
            price: current,
            ...(hasPreviousClose ? { previousClose } : {}),
            ...(change !== null ? { change } : {}),
            ...(changePercent !== null ? { changePercent } : {})
          }, {
            symbol,
            provider: 'Yahoo',
            price: current,
            observedAt: provenance.sourceTimestamp ?? null,
            receivedAt,
            currency: data.currency ?? data.price.currency,
            exchange: data.exchange ?? data.price.exchange,
            assetType: data.quoteType ?? data.price.quoteType,
            marketSession: marketState,
            delayClass,
            cacheStatus: data.cacheStatus,
            requestSequence
          });
        }
      }
      if (price === null) marketDataProviderHealth.recordFailure('YAHOO', Date.now(), symbol);
    } catch (error: unknown) {
      marketDataProviderHealth.recordFailure('YAHOO', Date.now(), symbol);
      logSafeDiagnostic('warn', 'market-data', error);
    }
  }

  throwIfQuoteAborted(options.signal);
  if (price === null) {
    const fallback = force
      ? await fetchFallbackPrice(symbol, true)
      : await fetchFallbackPrice(symbol);
    throwIfQuoteAborted(options.signal);
    if (fallback) {
      price = fallback.price;
      sourceName = fallback.sourceName;
      quoteDetails = { ...fallback.quoteDetails, requestSequence, requestStartedAt };
    }
  }

  const updatedAt = price ? Date.now() : null;

  return {
    price,
    sourceName,
    updatedAt,
    requestStartedAt,
    requestSequence,
    quoteDetails,
    error: price ? null : "Quote unavailable via Freedom TradeNet, Yahoo, Finnhub, and Twelve Data"
  };
}
