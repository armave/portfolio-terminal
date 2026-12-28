import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketHistoryRequest, MarketHistoryResult } from './marketDataContracts';
import {
  createMarketHistoryArchiveEntry,
  mergeMarketHistoryArchiveEntries,
  MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS,
  type MarketHistoryArchiveEntry
} from './marketHistoryArchive';
import { createMarketHistoryArchiveRuntime } from './marketHistoryArchiveRuntime';

const session = { identity: 'admin:account-1', generation: 2 };
const instrument = {
  id: 'EQUITY:US:AAPL',
  symbol: 'AAPL',
  exchange: 'US',
  assetType: 'EQUITY' as const,
  quoteCurrency: 'USD',
  aliases: [],
  providerSymbols: {}
};
const startAt = Date.parse('2022-01-01T00:00:00.000Z');
const endAt = Date.parse('2026-12-28T12:00:00.000Z');
const request: MarketHistoryRequest = {
  instrument,
  startAt,
  endAt,
  interval: '1D'
};

function marketResult(range: { startAt: number; endAt: number }, receivedAt = Date.parse('2026-12-28T12:00:00.000Z')): MarketHistoryResult {
  return {
    points: [{ timestamp: range.endAt, price: 101, open: 100, high: 102, low: 99 }],
    observedAt: range.endAt,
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

function savedEntry(): MarketHistoryArchiveEntry {
  let entry: MarketHistoryArchiveEntry | null = null;
  let cursor = startAt;
  while (cursor < endAt) {
    const chunkEnd = Math.min(endAt, cursor + MARKET_HISTORY_ARCHIVE_MAX_RANGE_MS);
    const chunk = createMarketHistoryArchiveEntry(marketResult({
      startAt: cursor,
      endAt: chunkEnd
    }, endAt), { startAt: cursor, endAt: chunkEnd });
    entry = entry
      ? mergeMarketHistoryArchiveEntries([entry], [chunk])[0]
      : chunk;
    cursor = chunkEnd;
  }
  if (!entry) throw new Error('Test archive range must be non-empty.');
  return entry;
}

function harness(options: {
  role?: 'admin' | 'guest';
  local?: MarketHistoryArchiveEntry[];
  cloud?: MarketHistoryArchiveEntry[];
  fetch?: (request: MarketHistoryRequest) => Promise<MarketHistoryResult>;
  isCurrent?: () => boolean;
  pullError?: boolean;
} = {}) {
  const loadLocalArchive = vi.fn(async () => options.local ?? []);
  const saveLocalArchive = vi.fn(async (_entries: readonly MarketHistoryArchiveEntry[]) => true);
  const pullCloudArchive = vi.fn(async (_options: { isCurrentSession: () => boolean }) => {
    if (options.pullError) throw new Error('cloud unavailable');
    return options.cloud ?? [];
  });
  const pushCloudArchive = vi.fn(async (
    _entries: readonly MarketHistoryArchiveEntry[],
    _options: { isCurrentSession: () => boolean }
  ) => true);
  const fetchDailyHistory = vi.fn((next: MarketHistoryRequest) =>
    options.fetch ? options.fetch(next) : Promise.resolve(marketResult(next))
  );
  const logSafeDiagnostic = vi.fn();
  const runtime = createMarketHistoryArchiveRuntime({
    getAccountRole: () => options.role ?? 'admin',
    captureSession: () => session,
    isSessionCurrent: () => options.isCurrent ? options.isCurrent() : true,
    loadLocalArchive,
    saveLocalArchive,
    pullCloudArchive,
    pushCloudArchive,
    fetchDailyHistory,
    logSafeDiagnostic
  });
  return { runtime, loadLocalArchive, saveLocalArchive, pullCloudArchive, pushCloudArchive, fetchDailyHistory, logSafeDiagnostic };
}

describe('market history archive runtime', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fetches portfolio-inception history in sequential 366-day provider requests and persists both copies', async () => {
    const h = harness();
    const loaded = await h.runtime.loadMarketHistory(request);

    expect(h.fetchDailyHistory.mock.calls.length).toBeGreaterThan(4);
    for (const [next] of h.fetchDailyHistory.mock.calls) {
      expect(next.interval).toBe('1D');
      expect(next.endAt - next.startAt).toBeLessThanOrEqual(366 * 24 * 60 * 60 * 1000);
    }
    expect(h.saveLocalArchive).toHaveBeenCalledTimes(1);
    expect(h.pushCloudArchive).toHaveBeenCalledTimes(1);
    expect(h.pushCloudArchive.mock.calls[0]?.[0]?.[0]?.coverageRanges[0]?.startAt).toBe(startAt);
    expect(loaded).toMatchObject({ provider: 'FINNHUB', quality: 'complete', interval: '1D' });
  });

  it('refreshes only the latest overlap for a fully archived series', async () => {
    const h = harness({ local: [savedEntry()] });
    await h.runtime.loadMarketHistory(request);

    expect(h.fetchDailyHistory).toHaveBeenCalledTimes(1);
    expect(h.fetchDailyHistory.mock.calls[0][0].startAt).toBe(endAt - 3 * 24 * 60 * 60 * 1000);
    expect(h.fetchDailyHistory.mock.calls[0][0].endAt).toBe(endAt);
  });

  it('keeps last-known-good local candles when the provider and encrypted cloud are unavailable', async () => {
    const existing = savedEntry();
    const h = harness({
      local: [existing],
      pullError: true,
      fetch: async () => { throw new Error('provider unavailable'); }
    });
    const loaded = await h.runtime.loadMarketHistory(request);

    expect(loaded.freshness).toBe('stale');
    expect(loaded.points).toEqual(existing.points);
    expect(loaded.issues).toContain('Refresh failed; showing the last successfully saved daily history.');
    expect(h.saveLocalArchive).not.toHaveBeenCalled();
    expect(h.logSafeDiagnostic).toHaveBeenCalled();
  });

  it('keeps guest market history local and never attempts administrator cloud storage', async () => {
    const h = harness({ role: 'guest', local: [savedEntry()] });
    await h.runtime.loadMarketHistory(request);

    expect(h.pullCloudArchive).not.toHaveBeenCalled();
    expect(h.pushCloudArchive).not.toHaveBeenCalled();
    expect(h.fetchDailyHistory).toHaveBeenCalledTimes(1);
  });

  it('does not persist or publish a response after the account session changes', async () => {
    let current = true;
    const h = harness({
      isCurrent: () => current,
      fetch: async next => {
        const value = marketResult(next);
        current = false;
        return value;
      }
    });
    await expect(h.runtime.loadMarketHistory(request)).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.saveLocalArchive).not.toHaveBeenCalled();
    expect(h.pushCloudArchive).not.toHaveBeenCalled();
  });
});
