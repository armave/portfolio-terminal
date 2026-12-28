import type {
  InstrumentIdentity,
  MarketHistoryResult,
  MarketPricePoint
} from './marketDataContracts';

export const MARKET_HISTORY_ARCHIVE_SCHEMA_VERSION = 1 as const;
export const MARKET_HISTORY_ARCHIVE_INTERVAL = '1D' as const;
export const MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;
export const MARKET_HISTORY_ARCHIVE_REFRESH_OVERLAP_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_ARCHIVE_SERIES = 200;
const MAX_POINTS_PER_SERIES = 20_000;
const MAX_TOTAL_ARCHIVE_POINTS = 40_000;
const MAX_COVERAGE_RANGES = 100;

export interface MarketHistoryCoverageRange {
  startAt: number;
  endAt: number;
}

export interface MarketHistoryArchiveEntry {
  schemaVersion: typeof MARKET_HISTORY_ARCHIVE_SCHEMA_VERSION;
  instrument: InstrumentIdentity;
  interval: typeof MARKET_HISTORY_ARCHIVE_INTERVAL;
  provider: string;
  /** All distinct providers represented by the merged daily series. */
  providers?: string[];
  receivedAt: number;
  quality: 'complete' | 'partial';
  coverageRanges: MarketHistoryCoverageRange[];
  points: MarketPricePoint[];
  issues: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isInstrumentIdentity(value: unknown): value is InstrumentIdentity {
  if (!isRecord(value) ||
      typeof value.id !== 'string' || !value.id.trim() || value.id.length > 160 ||
      typeof value.symbol !== 'string' || !/^[A-Z0-9.^=_-]{1,32}$/.test(value.symbol) ||
      !(value.exchange === null || (typeof value.exchange === 'string' && /^[A-Z0-9-]{1,16}$/.test(value.exchange))) ||
      !['EQUITY', 'ETF', 'FUND', 'INDEX', 'FX', 'CRYPTO', 'OPTION', 'FUTURE', 'BOND', 'UNKNOWN'].includes(String(value.assetType)) ||
      !(value.quoteCurrency === null || (typeof value.quoteCurrency === 'string' && /^[A-Z]{3}$/.test(value.quoteCurrency))) ||
      !Array.isArray(value.aliases) ||
      !value.aliases.every(alias => typeof alias === 'string' && alias.length <= 32) ||
      !isRecord(value.providerSymbols)) return false;
  return Object.entries(value.providerSymbols).every(([provider, symbol]) =>
    /^[A-Z0-9_-]{1,32}$/.test(provider) &&
    typeof symbol === 'string' &&
    /^[A-Z0-9.^=_-]{1,40}$/.test(symbol)
  );
}

function normalizePoint(value: unknown): MarketPricePoint | null {
  if (!isRecord(value) || !isPositiveSafeInteger(value.timestamp) ||
      typeof value.price !== 'number' || !Number.isFinite(value.price) || value.price <= 0) return null;
  for (const field of ['open', 'high', 'low'] as const) {
    const optional = value[field];
    if (optional !== undefined && (typeof optional !== 'number' || !Number.isFinite(optional) || optional <= 0)) return null;
  }
  if (value.volume !== undefined &&
      (typeof value.volume !== 'number' || !Number.isFinite(value.volume) || value.volume < 0)) return null;
  if (typeof value.high === 'number' && typeof value.low === 'number' && value.high < value.low) return null;
  return {
    timestamp: value.timestamp,
    price: value.price,
    ...(typeof value.open === 'number' ? { open: value.open } : {}),
    ...(typeof value.high === 'number' ? { high: value.high } : {}),
    ...(typeof value.low === 'number' ? { low: value.low } : {}),
    ...(typeof value.volume === 'number' ? { volume: value.volume } : {})
  };
}

function normalizeCoverageRanges(value: unknown): MarketHistoryCoverageRange[] | null {
  if (!Array.isArray(value) || value.length > MAX_COVERAGE_RANGES) return null;
  const ranges: MarketHistoryCoverageRange[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate) ||
        !isPositiveSafeInteger(candidate.startAt) ||
        !isPositiveSafeInteger(candidate.endAt) ||
        candidate.endAt <= candidate.startAt) return null;
    ranges.push({ startAt: candidate.startAt, endAt: candidate.endAt });
  }
  ranges.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
  return mergeCoverageRanges(ranges);
}

function strictInceptionDateTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const timestamp = Date.parse(value + 'T00:00:00.000Z');
  return Number.isSafeInteger(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
    ? timestamp
    : null;
}

/**
 * Resolve only explicitly dated portfolio evidence. Display-only dates such as
 * "22 Oct" and timestamps with ambiguous units are deliberately ignored.
 */
export function resolveMarketHistoryInceptionAt(
  tranches: unknown,
  positionStartDate: unknown,
  portfolioStartDate: unknown
): number | null {
  const instrumentDates: number[] = [];
  const addInstrumentDate = (value: unknown) => {
    const timestamp = strictInceptionDateTimestamp(value);
    if (timestamp !== null) instrumentDates.push(timestamp);
  };
  addInstrumentDate(positionStartDate);
  if (Array.isArray(tranches)) {
    for (const tranche of tranches) {
      if (!tranche || typeof tranche !== 'object' || Array.isArray(tranche)) continue;
      const row = tranche as Record<string, unknown>;
      if (typeof row.acquiredAt === 'number' && Number.isSafeInteger(row.acquiredAt) &&
          row.acquiredAt >= 1_000_000_000_000) {
        instrumentDates.push(row.acquiredAt);
      }
      addInstrumentDate(row.date);
      addInstrumentDate(row.purchaseDate);
    }
  }
  if (instrumentDates.length > 0) return Math.min(...instrumentDates);
  return strictInceptionDateTimestamp(portfolioStartDate);
}

export function mergeCoverageRanges(
  ranges: readonly MarketHistoryCoverageRange[]
): MarketHistoryCoverageRange[] {
  const sorted = [...ranges].sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
  const merged: MarketHistoryCoverageRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.startAt <= previous.endAt + 1) {
      previous.endAt = Math.max(previous.endAt, range.endAt);
    } else {
      merged.push({ startAt: range.startAt, endAt: range.endAt });
    }
  }
  return merged;
}

export function normalizeMarketHistoryArchiveEntry(value: unknown): MarketHistoryArchiveEntry | null {
  if (!isRecord(value) ||
      value.schemaVersion !== MARKET_HISTORY_ARCHIVE_SCHEMA_VERSION ||
      !isInstrumentIdentity(value.instrument) ||
      value.interval !== MARKET_HISTORY_ARCHIVE_INTERVAL ||
      typeof value.provider !== 'string' || !value.provider.trim() || value.provider.length > 64 ||
      (value.providers !== undefined && (!Array.isArray(value.providers) || value.providers.length === 0 || value.providers.length > 8 ||
        !value.providers.every(provider => typeof provider === 'string' && provider.trim().length > 0 && provider.length <= 64))) ||
      !isPositiveSafeInteger(value.receivedAt) ||
      (value.quality !== 'complete' && value.quality !== 'partial') ||
      !Array.isArray(value.points) || value.points.length === 0 || value.points.length > MAX_POINTS_PER_SERIES ||
      !Array.isArray(value.issues) || value.issues.length > 100 ||
      !value.issues.every(issue => typeof issue === 'string' && issue.length <= 500)) return null;

  const points: MarketPricePoint[] = [];
  const timestamps = new Set<number>();
  for (const candidate of value.points) {
    const point = normalizePoint(candidate);
    if (!point || timestamps.has(point.timestamp)) return null;
    timestamps.add(point.timestamp);
    points.push(point);
  }
  points.sort((a, b) => a.timestamp - b.timestamp);
  const coverageRanges = normalizeCoverageRanges(value.coverageRanges);
  if (!coverageRanges || coverageRanges.length === 0) return null;

  const providerValues: unknown[] = Array.isArray(value.providers) ? value.providers : [value.provider];
  const providers = [...new Set(providerValues
    .filter((provider): provider is string => typeof provider === 'string')
    .map(provider => provider.trim().toUpperCase()))].sort();
  return {
    schemaVersion: MARKET_HISTORY_ARCHIVE_SCHEMA_VERSION,
    instrument: {
      id: value.instrument.id,
      symbol: value.instrument.symbol,
      exchange: value.instrument.exchange,
      assetType: value.instrument.assetType,
      quoteCurrency: value.instrument.quoteCurrency,
      aliases: [...value.instrument.aliases],
      providerSymbols: { ...value.instrument.providerSymbols }
    },
    interval: MARKET_HISTORY_ARCHIVE_INTERVAL,
    provider: providers.length > 1 ? 'MIXED' : (providers[0] ?? value.provider.trim().toUpperCase()),
    providers,
    receivedAt: value.receivedAt,
    quality: value.quality,
    coverageRanges,
    points,
    issues: [...value.issues]
  };
}

export function isMarketHistoryArchiveEntryList(value: unknown): value is MarketHistoryArchiveEntry[] {
  return Array.isArray(value) &&
    value.length <= MAX_ARCHIVE_SERIES &&
    value.every(entry => normalizeMarketHistoryArchiveEntry(entry) !== null) &&
    value.reduce((total, entry) => total + (isRecord(entry) && Array.isArray(entry.points) ? entry.points.length : 0), 0) <= MAX_TOTAL_ARCHIVE_POINTS;
}

export function createMarketHistoryArchiveEntry(
  result: MarketHistoryResult,
  coverage: MarketHistoryCoverageRange,
  instrument: InstrumentIdentity = result.instrument as InstrumentIdentity
): MarketHistoryArchiveEntry {
  if (!result.instrument || !instrument || !result.provider || !result.receivedAt ||
      !['D', '1D'].includes(String(result.interval || '').trim().toUpperCase()) ||
      !Array.isArray(result.points) || result.points.length === 0 ||
      result.quality === 'unavailable' ||
      !Number.isSafeInteger(coverage.startAt) || !Number.isSafeInteger(coverage.endAt) ||
      coverage.startAt <= 0 || coverage.endAt <= coverage.startAt ||
      coverage.endAt - coverage.startAt > MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS) {
    throw new TypeError('A validated daily history result and bounded coverage range are required.');
  }
  const candidate = normalizeMarketHistoryArchiveEntry({
    schemaVersion: MARKET_HISTORY_ARCHIVE_SCHEMA_VERSION,
    instrument,
    interval: MARKET_HISTORY_ARCHIVE_INTERVAL,
    provider: result.provider,
    providers: [result.provider],
    receivedAt: result.receivedAt,
    quality: result.quality,
    coverageRanges: [coverage],
    points: result.points,
    issues: result.issues.slice(0, 100).map(issue => issue.slice(0, 500))
  });
  if (!candidate) throw new TypeError('Daily market history cannot be stored because its normalized archive record is invalid.');
  return candidate;
}

function archiveKey(entry: MarketHistoryArchiveEntry): string {
  return entry.instrument.id + ':' + entry.interval;
}

export function mergeMarketHistoryArchiveEntries(
  current: readonly MarketHistoryArchiveEntry[],
  incoming: readonly MarketHistoryArchiveEntry[]
): MarketHistoryArchiveEntry[] {
  if (!isMarketHistoryArchiveEntryList(current) || !isMarketHistoryArchiveEntryList(incoming)) {
    throw new TypeError('Market history archive is malformed.');
  }
  const byKey = new Map<string, MarketHistoryArchiveEntry>();
  for (const entry of current) byKey.set(archiveKey(entry), normalizeMarketHistoryArchiveEntry(entry)!);
  for (const entry of incoming) {
    const key = archiveKey(entry);
    const previous = byKey.get(key);
    if (!previous) {
      byKey.set(key, normalizeMarketHistoryArchiveEntry(entry)!);
      continue;
    }
    if (previous.instrument.symbol !== entry.instrument.symbol ||
        previous.instrument.exchange !== entry.instrument.exchange ||
        previous.instrument.assetType !== entry.instrument.assetType ||
        previous.instrument.quoteCurrency !== entry.instrument.quoteCurrency) {
      throw new Error('A market history instrument ID was reused for different instrument metadata.');
    }
    const pointsByTimestamp = new Map(previous.points.map(point => [point.timestamp, point]));
    for (const point of entry.points) pointsByTimestamp.set(point.timestamp, point);
    const points = [...pointsByTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
    if (points.length > MAX_POINTS_PER_SERIES) {
      throw new RangeError('Daily market history series capacity was reached; the previous series was retained.');
    }
    const providers = [...new Set([
      ...(previous.providers ?? [previous.provider]),
      ...(entry.providers ?? [entry.provider])
    ])].sort();
    const issues = [...new Set([...previous.issues, ...entry.issues])].slice(0, 100);
    if (providers.length > 1) {
      issues.push('Daily history contains observations from multiple providers.');
    }
    byKey.set(key, {
      schemaVersion: MARKET_HISTORY_ARCHIVE_SCHEMA_VERSION,
      instrument: previous.instrument,
      interval: MARKET_HISTORY_ARCHIVE_INTERVAL,
      provider: providers.length > 1 ? 'MIXED' : (providers[0] ?? entry.provider),
      providers,
      receivedAt: Math.max(previous.receivedAt, entry.receivedAt),
      quality: previous.quality === 'complete' && entry.quality === 'complete' && providers.length === 1
        ? 'complete'
        : 'partial',
      coverageRanges: mergeCoverageRanges([...previous.coverageRanges, ...entry.coverageRanges]),
      points,
      issues: [...new Set(issues)].slice(0, 100)
    });
  }
  const result = [...byKey.values()].sort((a, b) => archiveKey(a).localeCompare(archiveKey(b)));
  const totalPoints = result.reduce((total, entry) => total + entry.points.length, 0);
  if (result.length > MAX_ARCHIVE_SERIES || totalPoints > MAX_TOTAL_ARCHIVE_POINTS) {
    throw new RangeError('Market history archive capacity was reached; the previous archive was retained.');
  }
  return result;
}

export function getMarketHistoryArchiveFetchRanges(
  entry: MarketHistoryArchiveEntry | null,
  startAt: number,
  endAt: number
): MarketHistoryCoverageRange[] {
  if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt) ||
      startAt <= 0 || endAt <= startAt) {
    throw new TypeError('A valid market history archive date range is required.');
  }
  const coverage = entry?.coverageRanges ?? [];
  const ranges: MarketHistoryCoverageRange[] = [];
  let cursor = startAt;

  for (const covered of coverage) {
    if (covered.endAt < startAt) continue;
    if (covered.startAt > endAt) break;
    const coveredStart = Math.max(startAt, covered.startAt);
    const coveredEnd = Math.min(endAt, covered.endAt);
    if (coveredStart > cursor) {
      ranges.push({
        startAt: Math.max(startAt, cursor - MARKET_HISTORY_ARCHIVE_REFRESH_OVERLAP_MS),
        endAt: coveredStart
      });
    }
    cursor = Math.max(cursor, coveredEnd + 1);
    if (cursor > endAt) break;
  }
  if (cursor <= endAt) {
    ranges.push({
      startAt: Math.max(startAt, cursor - MARKET_HISTORY_ARCHIVE_REFRESH_OVERLAP_MS),
      endAt
    });
  }
  if (ranges.length === 0) {
    ranges.push({
      startAt: Math.max(startAt, endAt - MARKET_HISTORY_ARCHIVE_REFRESH_OVERLAP_MS),
      endAt
    });
  }

  const chunks: MarketHistoryCoverageRange[] = [];
  for (const range of ranges) {
    let chunkStart = range.startAt;
    while (chunkStart < range.endAt) {
      const chunkEnd = Math.min(range.endAt, chunkStart + MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS);
      chunks.push({ startAt: chunkStart, endAt: chunkEnd });
      chunkStart = chunkEnd;
    }
  }
  return chunks;
}

export function marketHistoryArchiveEntryToResult(
  entry: MarketHistoryArchiveEntry,
  options: { stale?: boolean; issue?: string } = {}
): MarketHistoryResult {
  return {
    points: entry.points.map(point => ({ ...point })),
    observedAt: entry.points[entry.points.length - 1]?.timestamp ?? null,
    freshness: options.stale ? 'stale' : 'unknown',
    session: 'UNKNOWN',
    delayClass: 'unknown',
    quality: options.stale || entry.quality === 'partial' ? 'partial' : 'complete',
    issues: [...entry.issues, ...(options.issue ? [options.issue] : [])],
    instrument: entry.instrument,
    provider: entry.provider,
    receivedAt: entry.receivedAt,
    interval: entry.interval
  };
}
