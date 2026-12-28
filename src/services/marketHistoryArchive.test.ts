import { describe, expect, it } from 'vitest';
import type { MarketHistoryResult } from './marketDataContracts';
import type { MarketHistoryArchiveEntry } from './marketHistoryArchive';
import {
  createMarketHistoryArchiveEntry,
  getMarketHistoryArchiveFetchRanges,
  marketHistoryArchiveEntryToResult,
  mergeMarketHistoryArchiveEntries,
  normalizeMarketHistoryArchiveEntry,
  resolveMarketHistoryInceptionAt,
  MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS
} from './marketHistoryArchive';

const instrument = {
  id: 'EQUITY:US:AAPL',
  symbol: 'AAPL',
  exchange: 'US',
  assetType: 'EQUITY' as const,
  quoteCurrency: 'USD',
  aliases: [],
  providerSymbols: {}
};

function result(timestamp: number, receivedAt = Date.parse('2026-12-28T12:00:00.000Z')): MarketHistoryResult {
  return {
    points: [{ timestamp, price: 100, open: 99, high: 102, low: 98, volume: 1_000 }],
    observedAt: timestamp,
    freshness: 'unknown',
    session: 'UNKNOWN',
    delayClass: 'unknown',
    quality: 'complete',
    issues: [],
    instrument,
    provider: 'FINNHUB',
    receivedAt,
    interval: '1D'
  };
}

function fullyCoveredEntry(startAt: number, endAt: number): MarketHistoryArchiveEntry {
  let entry: MarketHistoryArchiveEntry | null = null;
  let cursor = startAt;
  while (cursor < endAt) {
    const chunkEnd = Math.min(endAt, cursor + MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS);
    const chunk = createMarketHistoryArchiveEntry(result(chunkEnd), {
      startAt: cursor,
      endAt: chunkEnd
    });
    entry = entry
      ? mergeMarketHistoryArchiveEntries([entry], [chunk])[0]
      : chunk;
    cursor = chunkEnd;
  }
  if (!entry) throw new Error('Test archive range must be non-empty.');
  return entry;
}

describe('daily market history archive', () => {
  it('chunks an inception baseline into provider-supported ranges no longer than 366 days', () => {
    const startAt = Date.parse('2020-01-01T00:00:00.000Z');
    const endAt = Date.parse('2024-01-01T00:00:00.000Z');
    const ranges = getMarketHistoryArchiveFetchRanges(null, startAt, endAt);

    expect(ranges.length).toBe(4);
    expect(ranges[0].startAt).toBe(startAt);
    expect(ranges[ranges.length - 1].endAt).toBe(endAt);
    for (const [index, range] of ranges.entries()) {
      expect(range.endAt - range.startAt).toBeLessThanOrEqual(MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS);
      if (index > 0) expect(range.startAt).toBe(ranges[index - 1].endAt);
    }
  });

  it('requests only the recent overlap after a complete baseline has been archived', () => {
    const startAt = Date.parse('2025-01-01T00:00:00.000Z');
    const endAt = Date.parse('2026-12-28T12:00:00.000Z');
    const entry = fullyCoveredEntry(startAt, endAt);

    expect(getMarketHistoryArchiveFetchRanges(entry, startAt, endAt)).toEqual([{
      startAt: endAt - 3 * 24 * 60 * 60 * 1000,
      endAt
    }]);
  });

  it('resumes an interrupted baseline from its last accepted coverage boundary', () => {
    const startAt = Date.parse('2020-01-01T00:00:00.000Z');
    const coveredEndAt = Date.parse('2021-01-01T00:00:00.000Z');
    const endAt = Date.parse('2023-01-01T00:00:00.000Z');
    const entry = createMarketHistoryArchiveEntry(result(coveredEndAt), {
      startAt,
      endAt: coveredEndAt
    });
    const ranges = getMarketHistoryArchiveFetchRanges(entry, startAt, endAt);

    expect(ranges[0].startAt).toBe(coveredEndAt + 1 - 3 * 24 * 60 * 60 * 1000);
    expect(ranges[ranges.length - 1].endAt).toBe(endAt);
  });

  it('merges revisions by timestamp without losing untouched HLOC observations', () => {
    const first = createMarketHistoryArchiveEntry({
      ...result(1_800_000_000_000),
      points: [
        { timestamp: 1_799_999_000_000, price: 98, open: 97, high: 100, low: 96 },
        { timestamp: 1_800_000_000_000, price: 99, open: 98, high: 101, low: 97 }
      ]
    }, { startAt: 1_799_900_000_000, endAt: 1_800_000_000_000 });
    const revised = createMarketHistoryArchiveEntry({
      ...result(1_800_000_000_000, 1_800_000_100_000),
      points: [{ timestamp: 1_800_000_000_000, price: 100, open: 98, high: 102, low: 97 }]
    }, { startAt: 1_799_999_000_000, endAt: 1_800_100_000_000 });

    const merged = mergeMarketHistoryArchiveEntries([first], [revised]);

    expect(merged).toHaveLength(1);
    expect(merged[0].points).toEqual([
      { timestamp: 1_799_999_000_000, price: 98, open: 97, high: 100, low: 96 },
      { timestamp: 1_800_000_000_000, price: 100, open: 98, high: 102, low: 97 }
    ]);
    expect(merged[0].coverageRanges).toEqual([{
      startAt: 1_799_900_000_000,
      endAt: 1_800_100_000_000
    }]);
  });

  it('marks a series mixed and partial when provider provenance changes across range fetches', () => {
    const first = createMarketHistoryArchiveEntry(result(1_799_999_000_000), {
      startAt: 1_799_000_000_000,
      endAt: 1_799_999_000_000
    });
    const secondResult = {
      ...result(1_800_000_000_000, 1_800_000_100_000),
      provider: 'FREEDOM TRADENET'
    };
    const second = createMarketHistoryArchiveEntry(secondResult, {
      startAt: 1_799_999_000_000,
      endAt: 1_800_100_000_000
    });

    const merged = mergeMarketHistoryArchiveEntries([first], [second])[0];

    expect(merged.provider).toBe('MIXED');
    expect(merged.providers).toEqual(['FINNHUB', 'FREEDOM TRADENET']);
    expect(merged.quality).toBe('partial');
    expect(merged.issues).toContain('Daily history contains observations from multiple providers.');
  });

  it('rejects malformed points and does not turn unsupported hourly data into daily records', () => {
    const entry = createMarketHistoryArchiveEntry(result(1_800_000_000_000), {
      startAt: 1_799_000_000_000,
      endAt: 1_800_000_000_000
    });
    expect(normalizeMarketHistoryArchiveEntry({
      ...entry,
      points: [{ timestamp: 1_800_000_000_000, price: Number.NaN }]
    })).toBeNull();
    expect(() => createMarketHistoryArchiveEntry({
      ...result(1_800_000_000_000),
      interval: '1H'
    }, { startAt: 1_799_000_000_000, endAt: 1_800_000_000_000 }))
      .toThrow('validated daily history');
  });

  it('prefers explicit instrument dates and ignores ambiguous display dates', () => {
    expect(resolveMarketHistoryInceptionAt([
      { date: '22 Oct', acquiredAt: 1_735_689_600_000 },
      { date: '2024-03-12' }
    ], '2025-01-01', '2020-06-01')).toBe(Date.parse('2024-03-12T00:00:00.000Z'));
    expect(resolveMarketHistoryInceptionAt([{ date: '22 Oct' }], '22 Oct', null)).toBeNull();
    expect(resolveMarketHistoryInceptionAt([{ acquiredAt: 1_735_689_600 }], null, null)).toBeNull();
    expect(resolveMarketHistoryInceptionAt([], null, '2020-06-01')).toBe(Date.parse('2020-06-01T00:00:00.000Z'));
  });

  it('returns last-known-good candles as stale when a refresh has an error', () => {
    const entry = createMarketHistoryArchiveEntry(result(1_800_000_000_000), {
      startAt: 1_799_000_000_000,
      endAt: 1_800_000_000_000
    });
    const value = marketHistoryArchiveEntryToResult(entry, {
      stale: true,
      issue: 'Refresh failed; showing the last successfully saved daily history.'
    });
    expect(value).toMatchObject({
      freshness: 'stale',
      quality: 'partial',
      points: [{ timestamp: 1_800_000_000_000, price: 100 }]
    });
    expect(value.issues).toContain('Refresh failed; showing the last successfully saved daily history.');
  });
});
