import { instrumentAliasRegistry } from './instrumentAliasRegistry';
import { resolveExchangeSession } from './exchangeCalendar';
/**
 * Provider-neutral market-data contracts.
 *
 * These functions validate untrusted provider values without guessing missing
 * currencies, observation timestamps, exchanges, or asset classifications.
 * Receipt time is intentionally independent from observation time.
 */

export type MarketDelayClass = 'live' | 'delayed' | 'indicative' | 'unknown';
export type MarketFreshness = 'fresh' | 'stale' | 'delayed' | 'indicative' | 'unknown';
export type MarketDataQuality = 'complete' | 'partial' | 'unknown';
export type MarketSession = 'PRE' | 'REGULAR' | 'POST' | 'OVERNIGHT' | 'CLOSED' | 'UNKNOWN';
export type MarketAssetType = 'EQUITY' | 'ETF' | 'FUND' | 'INDEX' | 'FX' | 'CRYPTO' | 'OPTION' | 'FUTURE' | 'BOND' | 'UNKNOWN';

export interface InstrumentIdentityInput {
  symbol: unknown;
  exchange?: unknown;
  assetType?: unknown;
  quoteCurrency?: unknown;
  aliases?: readonly unknown[];
  providerSymbols?: Readonly<Record<string, unknown>>;
  /** Optional historical effective date for auditable ticker-alias resolution. */
  asOf?: unknown;
  /** Resolve any registered alias to the symbol active on asOf (historical series only). */
  historicalSeries?: boolean;
}

export interface InstrumentIdentity {
  id: string;
  symbol: string;
  exchange: string | null;
  assetType: MarketAssetType;
  quoteCurrency: string | null;
  aliases: string[];
  providerSymbols: Record<string, string>;
}

export interface InstrumentIdentityResult {
  instrument: InstrumentIdentity | null;
  issues: string[];
}

const KNOWN_EXCHANGE_SUFFIXES = new Set([
  'US', 'NASDAQ', 'NYSE', 'AMEX', 'LSE', 'TSE', 'TSX', 'V',
  'HK', 'HKG', 'AS', 'PA', 'DE', 'XETRA', 'SW'
]);

const ASSET_TYPES = new Set<MarketAssetType>([
  'EQUITY', 'ETF', 'FUND', 'INDEX', 'FX', 'CRYPTO', 'OPTION', 'FUTURE', 'BOND', 'UNKNOWN'
]);

function normalizeToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return normalized || null;
}

export function normalizeCurrencyCode(value: unknown): string | null {
  const currency = normalizeToken(value);
  return currency && /^[A-Z]{3}$/.test(currency) ? currency : null;
}

function normalizeTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Convert a verified source timestamp to its UTC calendar date without guessing on invalid dates. */
function utcDateOnlyFromTimestamp(timestamp: number): string | null {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

/** Resolve an observation instant to its listing venue's local date when the exchange calendar is known. */
function exchangeDateOnlyFromTimestamp(timestamp: number, exchange: unknown): string | null {
  const normalizedExchange = normalizeToken(exchange);
  if (!normalizedExchange || !Number.isFinite(timestamp)) return null;
  try {
    const localDate = resolveExchangeSession({ exchange: normalizedExchange, at: timestamp }).localDate;
    return localDate || null;
  } catch {
    return null;
  }
}

function normalizeAssetType(value: unknown): MarketAssetType {
  const token = normalizeToken(value);
  return token && ASSET_TYPES.has(token as MarketAssetType)
    ? token as MarketAssetType
    : 'UNKNOWN';
}

function splitKnownExchangeSuffix(symbol: string): { symbol: string; exchange: string | null } {
  const dot = symbol.lastIndexOf('.');
  if (dot <= 0 || dot === symbol.length - 1) return { symbol, exchange: null };
  const suffix = symbol.slice(dot + 1);
  if (!KNOWN_EXCHANGE_SUFFIXES.has(suffix)) return { symbol, exchange: null };
  return { symbol: symbol.slice(0, dot), exchange: suffix };
}

/**
 * Creates a stable, explicit instrument identity.
 *
 * Only a known exchange suffix is separated. Share-class symbols such as
 * BRK.B remain intact. No currency or asset type is inferred from a ticker.
 */
export function normalizeInstrumentIdentity(input: InstrumentIdentityInput): InstrumentIdentityResult {
  const issues: string[] = [];
  const rawSymbol = normalizeToken(input.symbol);
  if (!rawSymbol) return { instrument: null, issues: ['Instrument symbol is missing.'] };
  if (!/^[A-Z0-9^][A-Z0-9.^=_-]{0,31}$/.test(rawSymbol)) {
    return { instrument: null, issues: ['Instrument symbol contains unsupported characters.'] };
  }

  const explicitExchange = normalizeToken(input.exchange);
  if (explicitExchange && !/^[A-Z0-9-]{1,16}$/.test(explicitExchange)) {
    return { instrument: null, issues: ['Exchange contains unsupported characters.'] };
  }
  const suffixParsed = splitKnownExchangeSuffix(rawSymbol);
  const parsed = explicitExchange
    ? {
        symbol: suffixParsed.exchange ? suffixParsed.symbol : rawSymbol,
        exchange: explicitExchange
      }
    : suffixParsed;
  const exchange = parsed.exchange || explicitExchange;
  const sourceSymbol = parsed.symbol;
  if (!sourceSymbol) return { instrument: null, issues: ['Instrument symbol is empty after exchange normalization.'] };
  // Historical alias resolution is explicitly opt-in: transactions without an
  // effective date keep their stored ticker, and no persisted history is rewritten.
  const effectiveAlias = exchange && typeof input.asOf === 'string'
    ? input.historicalSeries === true
      ? instrumentAliasRegistry.resolveCurrentSymbol(sourceSymbol, exchange, input.asOf)
      : instrumentAliasRegistry.resolve(sourceSymbol, exchange, input.asOf)
    : null;
  const symbol = effectiveAlias?.historicalSymbol ?? sourceSymbol;

  const assetToken = normalizeToken(input.assetType);
  const suppliedAssetType = normalizeAssetType(input.assetType);
  if (assetToken && suppliedAssetType === 'UNKNOWN') issues.push('Asset type is unsupported; classification remains unknown.');
  if (effectiveAlias && assetToken && suppliedAssetType !== 'UNKNOWN' &&
      suppliedAssetType !== normalizeAssetType(effectiveAlias.assetType)) {
    issues.push('Supplied asset type conflicts with the verified instrument alias; registry metadata was used.');
  }
  const assetType = effectiveAlias
    ? normalizeAssetType(effectiveAlias.assetType)
    : suppliedAssetType;

  const suppliedCurrency = input.quoteCurrency === undefined || input.quoteCurrency === null || input.quoteCurrency === ''
    ? null
    : normalizeCurrencyCode(input.quoteCurrency);
  if (input.quoteCurrency !== undefined && input.quoteCurrency !== null && input.quoteCurrency !== '' && !suppliedCurrency) {
    issues.push('Quote currency is invalid; currency remains unknown.');
  }
  if (effectiveAlias && suppliedCurrency && suppliedCurrency !== effectiveAlias.quoteCurrency) {
    issues.push('Supplied quote currency conflicts with the verified instrument alias; registry metadata was used.');
  }
  const quoteCurrency = effectiveAlias ? effectiveAlias.quoteCurrency : suppliedCurrency;

  if (input.aliases !== undefined && !Array.isArray(input.aliases)) {
    issues.push('Instrument aliases must be provided as an array.');
  }
  const recordedAliases = effectiveAlias?.record.symbols
    .map(version => normalizeToken(version.symbol))
    .filter((alias): alias is string => Boolean(alias) && alias !== symbol) ?? [];
  const aliases = [...new Set([
    ...(Array.isArray(input.aliases) ? input.aliases : []).map(normalizeToken),
    ...recordedAliases
  ].filter((alias): alias is string => Boolean(alias) && alias !== symbol))];

  const providerSymbols: Record<string, string> = {};
  const providerSymbolEntries = input.providerSymbols && typeof input.providerSymbols === 'object' &&
      !Array.isArray(input.providerSymbols)
    ? Object.entries(input.providerSymbols)
    : [];
  if (input.providerSymbols !== undefined && input.providerSymbols !== null &&
      (typeof input.providerSymbols !== 'object' || Array.isArray(input.providerSymbols))) {
    issues.push('Provider symbol mappings must be provided as an object.');
  }
  for (const [provider, rawProviderSymbol] of providerSymbolEntries) {
    const providerKey = normalizeToken(provider);
    const providerSymbol = normalizeToken(rawProviderSymbol);
    if (providerKey && providerSymbol) providerSymbols[providerKey] = providerSymbol;
    else issues.push('An invalid provider symbol mapping was ignored.');
  }

  const id = effectiveAlias?.instrumentId ?? assetType + ':' + (exchange || 'UNSPECIFIED') + ':' + symbol;
  return {
    instrument: { id, symbol, exchange, assetType, quoteCurrency, aliases, providerSymbols },
    issues
  };
}

export interface MarketQuoteObservationInput {
  symbol: unknown;
  price: unknown;
  provider: unknown;
  receivedAt: unknown;
  observedAt?: unknown;
  currency?: unknown;
  exchange?: unknown;
  assetType?: unknown;
  session?: unknown;
  delayClass?: unknown;
  requestSequence?: unknown;
}

export interface MarketQuoteObservation {
  instrument: InstrumentIdentity;
  price: number;
  provider: string;
  observedAt: number | null;
  receivedAt: number;
  session: MarketSession;
  delayClass: MarketDelayClass;
  freshness: MarketFreshness;
  quality: MarketDataQuality;
  requestSequence: number | null;
}

export interface MarketQuoteObservationResult {
  observation: MarketQuoteObservation | null;
  issues: string[];
}

function normalizeMarketSession(value: unknown): MarketSession {
  const token = normalizeToken(value);
  if (!token) return 'UNKNOWN';
  if (['PRE', 'PREMARKET', 'PRE-MARKET'].includes(token)) return 'PRE';
  if (['REGULAR', 'MARKET', 'OPEN'].includes(token)) return 'REGULAR';
  if (['POST', 'POSTMARKET', 'POST-MARKET'].includes(token)) return 'POST';
  if (['OVERNIGHT', 'OVERNIGHT-SESSION', 'OVERNIGHT SESSION', 'NIGHT', 'NIGHT-SESSION'].includes(token)) return 'OVERNIGHT';
  if (['CLOSED', 'CLOSE'].includes(token)) return 'CLOSED';
  return 'UNKNOWN';
}

function normalizeDelayClass(value: unknown): MarketDelayClass {
  const token = normalizeToken(value);
  return token === 'LIVE' || token === 'REALTIME' ? 'live'
    : token === 'DELAYED' ? 'delayed'
      : token === 'INDICATIVE' ? 'indicative'
        : 'unknown';
}

function normalizeRequestSequence(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * Validates a quote without upgrading it to live merely because the response
 * was received recently. A source observation timestamp is required for a
 * fresh classification.
 */
export function normalizeMarketQuoteObservation(
  input: MarketQuoteObservationInput,
  options: { now?: number; maxAgeMs?: number; maxFutureSkewMs?: number } = {}
): MarketQuoteObservationResult {
  const now = Number.isFinite(options.now) ? options.now! : Date.now();
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs! >= 0
    ? options.maxAgeMs!
    : 5 * 60 * 1000;
  const maxFutureSkewMs = Number.isFinite(options.maxFutureSkewMs) && options.maxFutureSkewMs! >= 0
    ? options.maxFutureSkewMs!
    : 60 * 1000;
  const issues: string[] = [];
  const price = typeof input.price === 'number'
    ? input.price
    : typeof input.price === 'string' && input.price.trim()
      ? Number(input.price)
      : Number.NaN;
  const provider = normalizeToken(input.provider);
  const receivedAt = normalizeTimestamp(input.receivedAt);

  if (!Number.isFinite(price) || price <= 0) issues.push('Quote price must be a finite positive number.');
  if (!provider) issues.push('Quote provider is missing.');
  if (receivedAt === null) issues.push('Quote receipt timestamp is missing or invalid.');

  if (receivedAt !== null && receivedAt > now + maxFutureSkewMs) {
    issues.push('Quote receipt timestamp is in the future; observation was rejected.');
  }

  let observedAt = normalizeTimestamp(input.observedAt);
  if (input.observedAt !== undefined && input.observedAt !== null && observedAt === null) {
    issues.push('Provider observation timestamp is invalid; freshness remains unknown.');
  }
  if (observedAt !== null && receivedAt !== null && observedAt > receivedAt + maxFutureSkewMs) {
    observedAt = null;
    issues.push('Provider observation timestamp is later than receipt time; freshness remains unknown.');
  }

  // Alias validity is anchored to the provider's observation date in the listing
  // exchange's local calendar, never receipt time, browser time or the user's timezone.
  const identityInput: InstrumentIdentityInput = {
    symbol: input.symbol,
    exchange: input.exchange,
    assetType: input.assetType,
    quoteCurrency: input.currency
  };
  const baseIdentity = normalizeInstrumentIdentity(identityInput);
  const identityAsOf = observedAt === null
    ? null
    : exchangeDateOnlyFromTimestamp(observedAt, baseIdentity.instrument?.exchange);
  const identity = identityAsOf
    ? normalizeInstrumentIdentity({ ...identityInput, asOf: identityAsOf })
    : baseIdentity;
  issues.push(...identity.issues);

  if (!Number.isFinite(price) || price <= 0 || !provider || receivedAt === null ||
      receivedAt > now + maxFutureSkewMs || !identity.instrument) {
    return { observation: null, issues };
  }

  const delayClass = normalizeDelayClass(input.delayClass);
  let freshness: MarketFreshness = 'unknown';
  if (delayClass === 'delayed') freshness = 'delayed';
  else if (delayClass === 'indicative') freshness = 'indicative';
  else if (observedAt !== null) {
    const ageMs = now - observedAt;
    // Age is objective even when the provider's delay classification is not.
    // A recent observation is called fresh only when the provider confirms live data.
    if (ageMs < 0 || ageMs > maxAgeMs) freshness = 'stale';
    else if (delayClass === 'live') freshness = 'fresh';
  }

  const hasCurrency = identity.instrument.quoteCurrency !== null;
  const quality: MarketDataQuality = observedAt !== null && hasCurrency
    ? 'complete'
    : 'partial';
  if (!hasCurrency) issues.push('Quote currency is unknown; currency conversion is unavailable.');
  if (observedAt === null) issues.push('Quote observation time is unknown; live freshness cannot be verified.');

  return {
    observation: {
      instrument: identity.instrument,
      price,
      provider,
      observedAt,
      receivedAt,
      session: normalizeMarketSession(input.session),
      delayClass,
      freshness,
      quality,
      requestSequence: normalizeRequestSequence(input.requestSequence)
    },
    issues
  };
}

export interface MarketPricePoint {
  timestamp: number;
  /** Close/last price retained as the common scalar consumed by existing analytics. */
  price: number;
  open?: number;
  high?: number;
  low?: number;
  volume?: number;
}

export interface MarketHistoryResult {
  points: MarketPricePoint[];
  /** Latest source observation represented by this series, independent of receipt time. */
  observedAt: number | null;
  /** Unknown unless an interval-aware exchange calendar can verify series recency. */
  freshness: MarketFreshness;
  session: MarketSession;
  delayClass: MarketDelayClass;
  quality: 'complete' | 'partial' | 'unavailable';
  issues: string[];
  instrument?: InstrumentIdentity;
  provider?: string;
  receivedAt?: number;
  interval?: string;
  /** Explicit caller-supplied expected observations; omitted when no verified calendar is available. */
  missingTimestamps?: number[];
  /** App-owned manual corrections applied on top of the unchanged provider snapshot. */
  correctionStatus?: 'applied' | 'review_required';
  correctionCount?: number;
}

export interface MarketQuoteRequest {
  instrument: InstrumentIdentity;
  force?: boolean;
  signal?: AbortSignal;
}

export interface MarketHistoryRequest {
  instrument: InstrumentIdentity;
  startAt: number;
  endAt: number;
  interval: string;
  signal?: AbortSignal;
}

/** Provider adapters return normalized contracts, never provider JSON or untyped values. */
export interface MarketDataProviderAdapter {
  readonly providerId: string;
  fetchQuote(request: MarketQuoteRequest): Promise<MarketQuoteObservationResult>;
  fetchHistory(request: MarketHistoryRequest): Promise<MarketHistoryResult>;
}

/** Normalizes, validates, sorts, and de-duplicates untrusted historical prices. */
export function normalizeMarketHistoryPoints(
  input: unknown,
  options: { maxPoints?: number } = {}
): MarketHistoryResult {
  if (!Array.isArray(input)) {
    return {
      points: [],
      observedAt: null,
      freshness: 'unknown',
      session: 'UNKNOWN',
      delayClass: 'unknown',
      quality: 'unavailable',
      issues: ['Historical price response is not an array.']
    };
  }
  const requestedMaxPoints = options.maxPoints ?? 20_000;
  const maxPoints = Number.isFinite(requestedMaxPoints)
    ? Math.max(1, Math.min(20_000, Math.floor(requestedMaxPoints)))
    : 20_000;
  const issues: string[] = [];
  const byTimestamp = new Map<number, MarketPricePoint>();
  const conflictedTimestamps = new Set<number>();
  for (const [index, item] of input.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.push('Historical row ' + (index + 1) + ' is malformed.');
      continue;
    }
    const row = item as Record<string, unknown>;
    const timestamp = normalizeTimestamp(row.timestamp ?? row.time ?? row.date ?? row.t);
    const priceValue = row.price ?? row.close ?? row.value ?? row.c;
    const price = typeof priceValue === 'number'
      ? priceValue
      : typeof priceValue === 'string' && priceValue.trim()
        ? Number(priceValue)
        : Number.NaN;
    if (timestamp === null || !Number.isFinite(price) || price <= 0) {
      issues.push('Historical row ' + (index + 1) + ' has an invalid timestamp or close price.');
      continue;
    }
    const readOptionalPrice = (value: unknown): number | undefined => {
      if (value === undefined || value === null || value === '') return undefined;
      const parsed = typeof value === 'number' ? value
        : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    };
    const open = readOptionalPrice(row.open ?? row.o);
    const high = readOptionalPrice(row.high ?? row.h);
    const low = readOptionalPrice(row.low ?? row.l);
    if ((row.open ?? row.o) != null && open === undefined) issues.push('Historical row ' + (index + 1) + ' has invalid open; open was omitted.');
    if ((row.high ?? row.h) != null && high === undefined) issues.push('Historical row ' + (index + 1) + ' has invalid high; high was omitted.');
    if ((row.low ?? row.l) != null && low === undefined) issues.push('Historical row ' + (index + 1) + ' has invalid low; low was omitted.');
    if (high !== undefined && low !== undefined && high < low) {
      issues.push('Historical row ' + (index + 1) + ' has high below low; high and low were omitted.');
    }
    const validHighLow = high !== undefined && low !== undefined && high >= low;
    const volumeValue = row.volume ?? row.v;
    const volume = volumeValue === undefined || volumeValue === null
      ? undefined
      : typeof volumeValue === 'number' ? volumeValue
        : typeof volumeValue === 'string' && volumeValue.trim() ? Number(volumeValue) : Number.NaN;
    if (volume !== undefined && (!Number.isFinite(volume) || volume < 0)) {
      issues.push('Historical row ' + (index + 1) + ' has invalid volume; volume was omitted.');
    }
    if (conflictedTimestamps.has(timestamp)) continue;
    const candidate: MarketPricePoint = {
      timestamp,
      price,
      ...(open !== undefined ? { open } : {}),
      ...(validHighLow ? { high, low } : {}),
      ...(volume !== undefined && Number.isFinite(volume) && volume >= 0 ? { volume } : {})
    };
    const previous = byTimestamp.get(timestamp);
    if (!previous) {
      byTimestamp.set(timestamp, candidate);
      continue;
    }
    const hasConflictingValues =
      previous.price !== candidate.price ||
      (previous.open !== undefined && candidate.open !== undefined && previous.open !== candidate.open) ||
      (previous.high !== undefined && candidate.high !== undefined && previous.high !== candidate.high) ||
      (previous.low !== undefined && candidate.low !== undefined && previous.low !== candidate.low) ||
      (previous.volume !== undefined && candidate.volume !== undefined && previous.volume !== candidate.volume);
    if (hasConflictingValues) {
      byTimestamp.delete(timestamp);
      conflictedTimestamps.add(timestamp);
      issues.push('Conflicting historical observations share timestamp ' + timestamp + '; all rows for that timestamp were withheld.');
      continue;
    }
    byTimestamp.set(timestamp, {
      timestamp,
      price: previous.price,
      ...(previous.open ?? candidate.open) !== undefined ? { open: previous.open ?? candidate.open } : {},
      ...(previous.high ?? candidate.high) !== undefined ? { high: previous.high ?? candidate.high } : {},
      ...(previous.low ?? candidate.low) !== undefined ? { low: previous.low ?? candidate.low } : {},
      ...(previous.volume ?? candidate.volume) !== undefined ? { volume: previous.volume ?? candidate.volume } : {}
    });
  }
  const points = [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
  if (points.length > maxPoints) {
    points.splice(0, points.length - maxPoints);
    issues.push('Historical points were bounded to the most recent ' + maxPoints + ' observations.');
  }
  const quality = points.length === 0 ? 'unavailable' : issues.length > 0 ? 'partial' : 'complete';
  return {
    points,
    observedAt: points.length > 0 ? points[points.length - 1].timestamp : null,
    freshness: 'unknown',
    session: 'UNKNOWN',
    delayClass: 'unknown',
    quality,
    issues
  };
}

export interface FxRateInput {
  baseCurrency: unknown;
  quoteCurrency: unknown;
  rate: unknown;
  provider: unknown;
  observedAt?: unknown;
  receivedAt: unknown;
  /** Optional provider-specific FX trading session; never inferred. */
  session?: unknown;
}

export interface FxRate {
  baseCurrency: string;
  quoteCurrency: string;
  /** Quote-currency units for one unit of base currency. Never reverse implicitly. */
  direction: 'BASE_TO_QUOTE';
  rate: number;
  provider: string;
  observedAt: number | null;
  receivedAt: number;
  session: string | null;
  quality: MarketDataQuality;
}

export interface FxRateProviderAdapter {
  readonly providerId: string;
  fetchRate(
    baseCurrency: string,
    quoteCurrency: string,
    signal?: AbortSignal
  ): Promise<{ rate: FxRate | null; issues: string[] }>;
}

export interface FxRateProviderRegistryResult {
  rate: FxRate | null;
  provider: string | null;
  issues: string[];
}

export interface FxRateProviderRegistry {
  list(): readonly string[];
  fetchExactPair(
    baseCurrency: unknown,
    quoteCurrency: unknown,
    signal?: AbortSignal
  ): Promise<FxRateProviderRegistryResult>;
}

/**
 * Tries providers in declared priority order for one exact BASE_TO_QUOTE pair.
 * It does not reverse/infer a pair, and does not retain stale or partial rates.
 */
export function createFxRateProviderRegistry(
  adapters: readonly FxRateProviderAdapter[],
  options: { now?: () => number; maxAgeMs?: number; maxFutureSkewMs?: number } = {}
): FxRateProviderRegistry {
  const providers = new Map<string, FxRateProviderAdapter>();
  for (const adapter of adapters) {
    const id = normalizeToken(adapter.providerId);
    if (!id || providers.has(id)) {
      throw new Error('FX provider IDs must be non-empty and unique.');
    }
    providers.set(id, adapter);
  }
  const now = options.now ?? Date.now;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs! >= 0
    ? options.maxAgeMs!
    : 24 * 60 * 60 * 1000;
  const maxFutureSkewMs = Number.isFinite(options.maxFutureSkewMs) && options.maxFutureSkewMs! >= 0
    ? options.maxFutureSkewMs!
    : 60 * 1000;
  const createAbortError = () => {
    const error = new Error('FX rate request was aborted.');
    error.name = 'AbortError';
    return error;
  };
  return {
    list: () => [...providers.keys()],
    async fetchExactPair(baseValue, quoteValue, signal) {
      const baseCurrency = normalizeCurrencyCode(baseValue);
      const quoteCurrency = normalizeCurrencyCode(quoteValue);
      const issues: string[] = [];
      if (!baseCurrency || !quoteCurrency || baseCurrency === quoteCurrency) {
        return { rate: null, provider: null, issues: ['A valid, distinct FX currency pair is required.'] };
      }
      for (const [providerId, adapter] of providers) {
        if (signal?.aborted) throw createAbortError();
        try {
          const result = await adapter.fetchRate(baseCurrency, quoteCurrency, signal);
          if (Array.isArray(result?.issues)) issues.push(...result.issues);
          if (!result?.rate) continue;
          const candidate = result.rate;
          if (candidate.baseCurrency !== baseCurrency || candidate.quoteCurrency !== quoteCurrency ||
              candidate.direction !== 'BASE_TO_QUOTE') {
            issues.push(providerId + ' returned a different or reversed FX pair; the rate was ignored.');
            continue;
          }
          if (normalizeToken(candidate.provider) !== providerId) {
            issues.push(providerId + ' returned mismatched FX provider provenance; the rate was ignored.');
            continue;
          }
          const normalized = normalizeFxRate({
            baseCurrency: candidate.baseCurrency,
            quoteCurrency: candidate.quoteCurrency,
            rate: candidate.rate,
            provider: candidate.provider,
            observedAt: candidate.observedAt,
            receivedAt: candidate.receivedAt,
            session: candidate.session
          }, { now: now(), maxFutureSkewMs });
          issues.push(...normalized.issues);
          if (!normalized.rate || !isFxRateUsableForConversion(normalized.rate, now(), maxAgeMs)) {
            issues.push(providerId + ' returned an incomplete, stale or unverifiable FX rate.');
            continue;
          }
          return { rate: normalized.rate, provider: providerId, issues };
        } catch (error) {
          if (signal?.aborted || (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')) {
            throw createAbortError();
          }
          issues.push(providerId + ' FX lookup failed: ' + (error instanceof Error ? error.message : String(error)));
        }
      }
      return { rate: null, provider: null, issues };
    }
  };
}

export interface MarketHistoryResponseInput {
  symbol: unknown;
  provider: unknown;
  receivedAt: unknown;
  interval: unknown;
  points: unknown;
  exchange?: unknown;
  assetType?: unknown;
  currency?: unknown;
  session?: unknown;
  delayClass?: unknown;
  /** Millisecond timestamps supplied by an independently verified exchange calendar. */
  expectedTimestamps?: readonly number[];
}

/** Return gaps only against explicit, caller-supplied expected observation times. */
export function findMissingMarketHistoryTimestamps(
  expectedTimestamps: readonly number[],
  points: readonly MarketPricePoint[]
): number[] {
  const observed = new Set(points.map(point => point.timestamp));
  return [...new Set(expectedTimestamps.filter(value =>
    Number.isSafeInteger(value) && value > 0
  ))].sort((a, b) => a - b).filter(timestamp => !observed.has(timestamp));
}

/**
 * Normalizes a historical-price response and attaches source/instrument
 * provenance. Invalid provenance downgrades the result rather than fabricating
 * an exchange, currency, provider, or observation timestamp.
 */
export function normalizeMarketHistoryResponse(
  input: MarketHistoryResponseInput,
  options: { maxPoints?: number } = {}
): MarketHistoryResult {
  const history = normalizeMarketHistoryPoints(input.points, options);
  // The latest valid source point anchors the identity date for the series.
  // Receipt time and the browser clock are not evidence of ticker validity.
  const identityAsOf = history.observedAt === null
    ? null
    : utcDateOnlyFromTimestamp(history.observedAt);
  const identity = normalizeInstrumentIdentity({
    symbol: input.symbol,
    exchange: input.exchange,
    assetType: input.assetType,
    quoteCurrency: input.currency,
    ...(identityAsOf ? { asOf: identityAsOf, historicalSeries: true } : {})
  });
  const provider = normalizeToken(input.provider);
  const receivedAt = normalizeTimestamp(input.receivedAt);
  const interval = normalizeToken(input.interval);
  const now = Date.now();
  const issues = [...history.issues, ...identity.issues];
  const futureReceipt = receivedAt !== null && receivedAt > now + 60 * 1000;
  const hasExpectedTimestamps = input.expectedTimestamps !== undefined;
  const expectedTimestamps = Array.isArray(input.expectedTimestamps)
    ? input.expectedTimestamps.filter(value => Number.isFinite(value) && value > 0)
    : [];
  if (hasExpectedTimestamps && (!Array.isArray(input.expectedTimestamps) ||
      expectedTimestamps.length !== input.expectedTimestamps.length)) {
    issues.push('Verified expected history timestamps contain invalid values.');
  }
  const missingTimestamps = hasExpectedTimestamps
    ? findMissingMarketHistoryTimestamps(expectedTimestamps, history.points)
    : [];
  if (missingTimestamps.length > 0) {
    issues.push('Historical series is missing ' + missingTimestamps.length + ' expected observations from the verified calendar.');
  }

  if (!provider) issues.push('Historical data provider is missing.');
  if (receivedAt === null) issues.push('Historical data receipt timestamp is missing or invalid.');
  else if (futureReceipt) issues.push('Historical data receipt timestamp is in the future; provenance is incomplete.');
  if (!interval) issues.push('Historical data interval is missing.');
  if (identity.instrument && !identity.instrument.quoteCurrency) {
    issues.push('Historical quote currency is unknown; currency conversion is unavailable.');
  }

  const quality = history.quality === 'unavailable' || history.points.length === 0
    ? 'unavailable'
    : history.quality === 'partial' || !identity.instrument || !identity.instrument.quoteCurrency ||
        !provider || receivedAt === null || futureReceipt || !interval || missingTimestamps.length > 0 ||
        (hasExpectedTimestamps && expectedTimestamps.length !== (input.expectedTimestamps as readonly number[]).length)
      ? 'partial'
      : 'complete';

  return {
    points: history.points,
    observedAt: history.observedAt,
    freshness: history.freshness,
    session: normalizeMarketSession(input.session),
    delayClass: normalizeDelayClass(input.delayClass),
    quality,
    issues,
    ...(identity.instrument ? { instrument: identity.instrument } : {}),
    ...(provider ? { provider } : {}),
    ...(receivedAt !== null && !futureReceipt ? { receivedAt } : {}),
    ...(interval ? { interval } : {}),
    ...(hasExpectedTimestamps ? { missingTimestamps } : {})
  };
}

/** Normalizes an explicit BASE_TO_QUOTE FX observation; no pair inversion is attempted. */
export function normalizeFxRate(
  input: FxRateInput,
  options: { now?: number; maxFutureSkewMs?: number } = {}
): { rate: FxRate | null; issues: string[] } {
  const issues: string[] = [];
  const now = Number.isFinite(options.now) ? options.now! : Date.now();
  const maxFutureSkewMs = Number.isFinite(options.maxFutureSkewMs) && options.maxFutureSkewMs! >= 0
    ? options.maxFutureSkewMs!
    : 60 * 1000;
  const baseCurrency = normalizeCurrencyCode(input.baseCurrency);
  const quoteCurrency = normalizeCurrencyCode(input.quoteCurrency);
  const provider = normalizeToken(input.provider);
  const rawRate = typeof input.rate === 'number'
    ? input.rate
    : typeof input.rate === 'string' && input.rate.trim() ? Number(input.rate) : Number.NaN;
  const receivedAt = normalizeTimestamp(input.receivedAt);
  let observedAt = normalizeTimestamp(input.observedAt);

  if (!baseCurrency || !quoteCurrency) issues.push('FX currency pair must contain two ISO-style three-letter codes.');
  if (baseCurrency && quoteCurrency && baseCurrency === quoteCurrency) issues.push('FX base and quote currencies must differ.');
  if (!Number.isFinite(rawRate) || rawRate <= 0) issues.push('FX rate must be a finite positive number.');
  if (!provider) issues.push('FX provider is missing.');
  if (receivedAt === null) issues.push('FX receipt timestamp is missing or invalid.');
  if (receivedAt !== null && receivedAt > now + maxFutureSkewMs) {
    issues.push('FX receipt timestamp is in the future; rate was rejected.');
  }
  if (input.observedAt !== undefined && input.observedAt !== null && observedAt === null) {
    issues.push('FX observation timestamp is invalid.');
  }
  if (observedAt !== null && receivedAt !== null && observedAt > receivedAt + maxFutureSkewMs) {
    observedAt = null;
    issues.push('FX observation timestamp is later than receipt time.');
  }
  if (!baseCurrency || !quoteCurrency || baseCurrency === quoteCurrency ||
      !Number.isFinite(rawRate) || rawRate <= 0 || !provider || receivedAt === null ||
      receivedAt > now + maxFutureSkewMs) {
    return { rate: null, issues };
  }
  const quality: MarketDataQuality = observedAt === null ? 'partial' : 'complete';
  if (quality === 'partial') issues.push('FX rate has no verifiable observation timestamp and must not be applied.');
  return {
    rate: {
      baseCurrency,
      quoteCurrency,
      direction: 'BASE_TO_QUOTE',
      rate: rawRate,
      provider,
      observedAt,
      receivedAt,
      session: normalizeToken(input.session),
      quality
    },
    issues
  };
}

export function isFxRateUsableForConversion(
  rate: FxRate,
  now = Date.now(),
  maxAgeMs = 24 * 60 * 60 * 1000
): boolean {
  if (
    !rate ||
    rate.quality !== 'complete' ||
    rate.direction !== 'BASE_TO_QUOTE' ||
    !normalizeCurrencyCode(rate.baseCurrency) ||
    !normalizeCurrencyCode(rate.quoteCurrency) ||
    rate.baseCurrency === rate.quoteCurrency ||
    !Number.isFinite(rate.rate) || rate.rate <= 0 ||
    !Number.isFinite(rate.receivedAt) || rate.receivedAt > now + 60 * 1000 ||
    typeof rate.provider !== 'string' || !rate.provider.trim() ||
    rate.observedAt === null || !Number.isFinite(rate.observedAt) ||
    rate.receivedAt < rate.observedAt ||
    !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0
  ) return false;
  const ageMs = now - rate.observedAt;
  return ageMs >= 0 && ageMs <= maxAgeMs;
}

/**
 * Returns a rate only for the exact requested BASE_TO_QUOTE pair.
 * Reverse or cross-pair reuse is rejected; callers must request the inverse
 * pair explicitly from a provider rather than silently invert a quote.
 */
export function getFxConversionRate(
  rate: FxRate | null | undefined,
  baseCurrency: unknown,
  quoteCurrency: unknown,
  now = Date.now(),
  maxAgeMs = 24 * 60 * 60 * 1000
): number | null {
  const expectedBase = normalizeCurrencyCode(baseCurrency);
  const expectedQuote = normalizeCurrencyCode(quoteCurrency);
  if (!expectedBase || !expectedQuote || expectedBase === expectedQuote) return null;
  if (!rate || rate.baseCurrency !== expectedBase || rate.quoteCurrency !== expectedQuote) return null;
  return isFxRateUsableForConversion(rate, now, maxAgeMs) ? rate.rate : null;
}

/**
 * Prevents an older provider response from replacing a newer observation.
 * If timestamps are unavailable, a lower request sequence (or older receipt)
 * cannot replace the current accepted observation.
 */
export function shouldAcceptMarketObservation(
  current: MarketQuoteObservation | null | undefined,
  candidate: MarketQuoteObservation
): boolean {
  if (!current) return true;
  if (candidate.instrument.id !== current.instrument.id) return false;
  if (current.observedAt !== null && candidate.observedAt === null) return false;
  if (current.observedAt !== null && candidate.observedAt !== null) {
    if (candidate.observedAt < current.observedAt) return false;
    if (candidate.observedAt > current.observedAt) return true;
  } else if (current.observedAt === null && candidate.observedAt !== null) {
    return true;
  }

  if (current.requestSequence !== null && candidate.requestSequence !== null &&
      candidate.requestSequence !== current.requestSequence) {
    return candidate.requestSequence > current.requestSequence;
  }
  return candidate.receivedAt >= current.receivedAt;
}
