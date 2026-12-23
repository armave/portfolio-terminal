import type {
  BrokerNetAssetsObservation,
  PortfolioPerformanceValuationSnapshot,
  PortfolioState,
  QuoteDetails
} from '../types/portfolio';

const POSITION_QUOTE_FIELDS = [
  'currentPrice',
  'quoteUpdatedAt',
  'quoteRequestStartedAt',
  'quoteRequestSequence',
  'quoteSource',
  'quoteDetails'
] as const;

const CASH_HOLDING_QUOTE_FIELDS = [
  'price',
  'currentPrice',
  'quoteUpdatedAt',
  'quoteRequestStartedAt',
  'quoteRequestSequence',
  'quoteSource',
  'quoteDetails'
] as const;

const LEGACY_HOLDING_QUOTE_FIELDS = [
  'currentPrice',
  'premarketPrice'
] as const;

export interface PortfolioDerivedQuoteRecord {
  currentPrice?: number | string;
  price?: number | string;
  premarketPrice?: number;
  quoteUpdatedAt?: number;
  quoteRequestStartedAt?: number;
  quoteRequestSequence?: number;
  quoteSource?: string;
  quoteDetails?: QuoteDetails | null;
}

export interface CollectionQuoteEntry {
  ticker: string;
  occurrence: number;
  values: PortfolioDerivedQuoteRecord;
}

/**
 * Versioned, account-scoped market/performance observations. The canonical
 * portfolio ledger remains API-compatible; this sidecar is a persistence
 * boundary, not a second source of financial truth.
 */
export interface PortfolioDerivedCacheSnapshot {
  version: 1;
  updatedAt: number;
  brokerNetAssetsHistory: BrokerNetAssetsObservation[] | null;
  performanceValuations: PortfolioPerformanceValuationSnapshot[] | null;
  portfolioEquity: number | null;
  portfolioEquityUpdatedAt: number | null;
  positions: Record<string, PortfolioDerivedQuoteRecord>;
  cashHoldings: CollectionQuoteEntry[];
  cashStocks: CollectionQuoteEntry[];
  legacyHoldings: CollectionQuoteEntry[];
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copyFields(value: unknown, fields: readonly string[]): PortfolioDerivedQuoteRecord {
  if (!isRecord(value)) return {};
  const result: PortfolioDerivedQuoteRecord = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(value, field) || value[field] === undefined) continue;
    (result as UnknownRecord)[field] = value[field];
  }
  return result;
}

function hasFields(value: PortfolioDerivedQuoteRecord): boolean {
  return Object.keys(value).length > 0;
}

function collectCollectionQuotes(values: unknown, fields: readonly string[]): CollectionQuoteEntry[] {
  if (!Array.isArray(values)) return [];
  const occurrences = new Map<string, number>();
  const result: CollectionQuoteEntry[] = [];
  for (const value of values) {
    if (!isRecord(value) || typeof value.ticker !== 'string') continue;
    const ticker = value.ticker.trim().toUpperCase();
    if (!ticker) continue;
    const occurrence = occurrences.get(ticker) ?? 0;
    occurrences.set(ticker, occurrence + 1);
    const quoteValues = copyFields(value, fields);
    if (hasFields(quoteValues)) result.push({ ticker, occurrence, values: quoteValues });
  }
  return result;
}

function mergeQuoteValues(
  current: unknown,
  cached: PortfolioDerivedQuoteRecord,
  preferCache: boolean
): UnknownRecord {
  const next = isRecord(current) ? { ...current } : {};
  if (!preferCache) return next;
  for (const [key, value] of Object.entries(cached)) next[key] = value;
  return next as T;
}

function mergeCollectionQuotes<T>(
  currentValues: T[] | undefined,
  cacheValues: CollectionQuoteEntry[],
  preferCache: boolean
): T[] | undefined {
  if (!Array.isArray(currentValues) || cacheValues.length === 0) return currentValues;
  const cacheByOccurrence = new Map(cacheValues.map(entry => [
    entry.ticker + ':' + entry.occurrence,
    entry.values
  ]));
  const occurrences = new Map<string, number>();
  let changed = false;
  const merged = currentValues.map(value => {
    if (!isRecord(value) || typeof value.ticker !== 'string') return value;
    const ticker = value.ticker.trim().toUpperCase();
    const occurrence = occurrences.get(ticker) ?? 0;
    occurrences.set(ticker, occurrence + 1);
    const key = ticker + ':' + occurrence;
    const cached = cacheByOccurrence.get(key);
    if (!cached) return value;
    const next = mergeQuoteValues(value, cached, preferCache);
    if (Object.keys(next).length !== Object.keys(value).length ||
        Object.keys(next).some(field => !Object.is(next[field], (value as UnknownRecord)[field]))) changed = true;
    return next as T;
  });
  return changed ? merged : currentValues;
}

/** Extract all cache-only observations without mutating the canonical state. */
export function extractPortfolioDerivedCache(
  state: Partial<PortfolioState>,
  updatedAt = Date.now()
): PortfolioDerivedCacheSnapshot {
  const positions: Record<string, PortfolioDerivedQuoteRecord> = {};
  for (const [ticker, position] of Object.entries(state.positions || {})) {
    const quoteValues = copyFields(position, POSITION_QUOTE_FIELDS);
    if (hasFields(quoteValues)) positions[ticker] = quoteValues;
  }
  return {
    version: 1,
    updatedAt: Number.isSafeInteger(updatedAt) && updatedAt > 0 ? updatedAt : Date.now(),
    brokerNetAssetsHistory: Array.isArray(state.brokerNetAssetsHistory)
      ? state.brokerNetAssetsHistory
      : null,
    performanceValuations: Array.isArray(state.performanceValuations)
      ? state.performanceValuations
      : null,
    portfolioEquity: Number.isFinite(state.portfolioEquity) ? Number(state.portfolioEquity) : null,
    portfolioEquityUpdatedAt: Number.isFinite(state.portfolioEquityUpdatedAt)
      ? Number(state.portfolioEquityUpdatedAt)
      : null,
    positions,
    cashHoldings: collectCollectionQuotes(state.cashCushion?.holdings, CASH_HOLDING_QUOTE_FIELDS),
    cashStocks: collectCollectionQuotes(state.cashStocks, CASH_HOLDING_QUOTE_FIELDS),
    legacyHoldings: collectCollectionQuotes(state.holdings, LEGACY_HOLDING_QUOTE_FIELDS)
  };
}

/** Validate a stored sidecar before it is allowed to overlay application state. */
export function parsePortfolioDerivedCache(value: unknown): PortfolioDerivedCacheSnapshot | null {
  if (!isRecord(value) || value.version !== 1 ||
      !Number.isSafeInteger(value.updatedAt) || Number(value.updatedAt) <= 0 ||
      !isRecord(value.positions) ||
      !Array.isArray(value.cashHoldings) ||
      !Array.isArray(value.cashStocks) ||
      !Array.isArray(value.legacyHoldings)) return null;

  const validCollection = (entries: unknown[]): boolean => entries.every(entry =>
    isRecord(entry) &&
    typeof entry.ticker === 'string' &&
    Number.isSafeInteger(entry.occurrence) &&
    Number(entry.occurrence) >= 0 &&
    isRecord(entry.values)
  );
  if (!validCollection(value.cashHoldings) ||
      !validCollection(value.cashStocks) ||
      !validCollection(value.legacyHoldings)) return null;

  const validHistory = value.brokerNetAssetsHistory === null ||
    (Array.isArray(value.brokerNetAssetsHistory) &&
      value.brokerNetAssetsHistory.every((item: unknown) => isRecord(item)));
  const validPerformance = value.performanceValuations === null ||
    (Array.isArray(value.performanceValuations) &&
      value.performanceValuations.every((item: unknown) => isRecord(item)));
  if (!validHistory || !validPerformance ||
      (value.portfolioEquity !== null && !Number.isFinite(value.portfolioEquity)) ||
      (value.portfolioEquityUpdatedAt !== null && !Number.isFinite(value.portfolioEquityUpdatedAt))) {
    return null;
  }

  return value as unknown as PortfolioDerivedCacheSnapshot;
}

/**
 * Restore cache fields after loading an old or compact portfolio snapshot.
 * Values embedded in a newer legacy snapshot win if the sidecar is older;
 * a sidecar written by the current runtime wins when its timestamp is current.
 */
export function applyPortfolioDerivedCache<T extends object>(
  state: T,
  cache: PortfolioDerivedCacheSnapshot,
  persistedSource?: Partial<PortfolioState>
): T {
  const next: UnknownRecord = { ...state };
  const source = (persistedSource || {}) as UnknownRecord;
  const sourceUpdatedAt = Number(source.lastUpdated) || 0;
  const preferCache = cache.updatedAt >= sourceUpdatedAt;

  const applyRoot = (key: string, value: unknown): void => {
    if (!preferCache) return;
    if (value === null || value === undefined) {
      if (key === 'brokerNetAssetsHistory' || key === 'performanceValuations') next[key] = [];
      else next[key] = undefined;
      return;
    }
    next[key] = value;
  };
  applyRoot('brokerNetAssetsHistory', cache.brokerNetAssetsHistory);
  applyRoot('performanceValuations', cache.performanceValuations);
  applyRoot('portfolioEquity', cache.portfolioEquity);
  applyRoot('portfolioEquityUpdatedAt', cache.portfolioEquityUpdatedAt);

  if (isRecord(next.positions)) {
    const restored: UnknownRecord = { ...next.positions };
    let changed = false;
    for (const [ticker, cached] of Object.entries(cache.positions)) {
      if (!isRecord(restored[ticker])) continue;
      const merged = mergeQuoteValues(restored[ticker], cached, preferCache);
      if (Object.keys(merged).length !== Object.keys(restored[ticker] as UnknownRecord).length ||
          Object.keys(merged).some(key => !Object.is(merged[key], (restored[ticker] as UnknownRecord)[key]))) {
        restored[ticker] = merged;
        changed = true;
      }
    }
    if (changed) next.positions = restored;
  }

  if (isRecord(next.cashCushion)) {
    const cashCushion = next.cashCushion as UnknownRecord;
    const holdings = mergeCollectionQuotes(
      Array.isArray(cashCushion.holdings) ? cashCushion.holdings as UnknownRecord[] : undefined,
      cache.cashHoldings,
      preferCache
    );
    if (holdings) next.cashCushion = { ...cashCushion, holdings };
  }

  const cashStocks = mergeCollectionQuotes(
    Array.isArray(next.cashStocks) ? next.cashStocks as UnknownRecord[] : undefined,
    cache.cashStocks,
    preferCache
  );
  if (cashStocks) next.cashStocks = cashStocks;

  const legacyHoldings = mergeCollectionQuotes(
    Array.isArray(next.holdings) ? next.holdings as UnknownRecord[] : undefined,
    cache.legacyHoldings,
    preferCache
  );
  if (legacyHoldings) next.holdings = legacyHoldings;

  return next as T;
}

/** Remove cache-only data from durable workspace and encrypted cloud projections. */
export function stripPortfolioDerivedCacheFields<T extends object>(state: T): T {
  const next: UnknownRecord = { ...state };
  delete next.brokerNetAssetsHistory;
  delete next.performanceValuations;
  delete next.portfolioEquity;
  delete next.portfolioEquityUpdatedAt;

  if (isRecord(next.positions)) {
    const positions: UnknownRecord = {};
    for (const [ticker, value] of Object.entries(next.positions)) {
      const position = isRecord(value) ? { ...value } : value;
      if (isRecord(position)) {
        for (const field of POSITION_QUOTE_FIELDS) delete position[field];
      }
      positions[ticker] = position;
    }
    next.positions = positions;
  }

  if (isRecord(next.cashCushion)) {
    const cashCushion = { ...next.cashCushion };
    if (Array.isArray(cashCushion.holdings)) {
      cashCushion.holdings = cashCushion.holdings.map(value => {
        if (!isRecord(value)) return value;
        const holding = { ...value };
        for (const field of CASH_HOLDING_QUOTE_FIELDS) delete holding[field];
        return holding;
      });
    }
    next.cashCushion = cashCushion;
  }

  if (Array.isArray(next.cashStocks)) {
    next.cashStocks = next.cashStocks.map(value => {
      if (!isRecord(value)) return value;
      const holding = { ...value };
      for (const field of CASH_HOLDING_QUOTE_FIELDS) delete holding[field];
      return holding;
    });
  }

  if (Array.isArray(next.holdings)) {
    next.holdings = next.holdings.map(value => {
      if (!isRecord(value)) return value;
      const holding = { ...value };
      for (const field of LEGACY_HOLDING_QUOTE_FIELDS) delete holding[field];
      return holding;
    });
  }

  return next as T;
}
