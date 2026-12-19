import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchLivePriceFromProviders } from './quoteProvider';
import {
  clearTrackedQuoteSnapshotCache,
  refreshTrackedQuotes,
  QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
} from './quotePolling';

vi.mock('./quoteProvider', () => ({
  fetchLivePriceFromProviders: vi.fn()
}));

function quoteResult(price: number, requestStartedAt: number, ticker: string) {
  return {
    price,
    sourceName: 'Yahoo',
    updatedAt: requestStartedAt + 10,
    requestStartedAt,
    requestSequence: 1000 + ticker.charCodeAt(0),
    quoteDetails: {
      marketState: 'REGULAR',
      freshness: 'fresh',
      receivedAt: requestStartedAt + 10,
      requestSequence: 1000 + ticker.charCodeAt(0),
      requestStartedAt,
      sourceTimestamp: requestStartedAt,
      price,
      change: 1,
      changePercent: 1
    }
  };
}

describe('refreshTrackedQuotes', () => {
  beforeEach(() => {
    clearTrackedQuoteSnapshotCache();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => vi.resetAllMocks());

  it('uses the same provider-comparison policy for every normalized unique ticker', async () => {
    vi.mocked(fetchLivePriceFromProviders)
      .mockImplementation(async (ticker, requestStartedAt = 0) =>
        quoteResult(ticker === 'AAPL' ? 100 : 200, requestStartedAt, ticker) as never
      );
    const record = vi.fn().mockReturnValue(true);

    await expect(refreshTrackedQuotes([' aapl ', 'AAPL', ' msft ', ''], 123, record)).resolves.toEqual({ updatedCount: 2, skipped: false });

    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(2);
    expect(fetchLivePriceFromProviders).toHaveBeenNthCalledWith(
      1, 'AAPL', 123, false, { preferRestSnapshot: true }
    );
    expect(fetchLivePriceFromProviders).toHaveBeenNthCalledWith(
      2, 'MSFT', 123, false, { preferRestSnapshot: true }
    );
    expect(record).toHaveBeenNthCalledWith(
      1, 'AAPL', 100, 'Yahoo', 133, expect.objectContaining({ sourceTimestamp: 123 }), 123
    );
    expect(record).toHaveBeenNthCalledWith(
      2, 'MSFT', 200, 'Yahoo', 133, expect.objectContaining({ sourceTimestamp: 123 }), 123
    );
  });

  it('bounds provider concurrency and applies results in the requested ticker order', async () => {
    const tickers = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META'];
    const releases = new Map<string, (result: ReturnType<typeof quoteResult>) => void>();
    vi.mocked(fetchLivePriceFromProviders).mockImplementation((ticker, _requestStartedAt = 0) =>
      new Promise((resolve) => {
        releases.set(ticker, (result) => resolve(result as never));
      }) as never
    );
    const record = vi.fn().mockReturnValue(true);

    const pending = refreshTrackedQuotes(tickers, 765, record);
    await Promise.resolve();
    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(4);

    releases.get('AAPL')!(quoteResult(100, 765, 'AAPL'));
    await vi.waitFor(() => expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(5));

    for (const [index, ticker] of tickers.entries()) {
      if (ticker !== 'AAPL') releases.get(ticker)!(quoteResult(100 + index, 765, ticker));
    }

    await expect(pending).resolves.toEqual({ updatedCount: 5, skipped: false });
    expect(record.mock.calls.map(([ticker]) => ticker)).toEqual(tickers);
  });

  it('passes force through to every provider comparison for an explicit refresh', async () => {
    vi.mocked(fetchLivePriceFromProviders).mockImplementation(async (ticker, requestStartedAt = 0, _force = false) =>
      quoteResult(150, requestStartedAt, ticker) as never
    );
    const record = vi.fn().mockReturnValue(true);

    await expect(refreshTrackedQuotes(['AAPL', 'MSFT'], 321, record, true)).resolves.toEqual({ updatedCount: 2, skipped: false });

    expect(fetchLivePriceFromProviders).toHaveBeenNthCalledWith(
      1, 'AAPL', 321, true, { preferRestSnapshot: true }
    );
    expect(fetchLivePriceFromProviders).toHaveBeenNthCalledWith(
      2, 'MSFT', 321, true, { preferRestSnapshot: true }
    );
  });

  it('counts only quotes accepted by the portfolio store', async () => {
    vi.mocked(fetchLivePriceFromProviders).mockImplementation(async (ticker, requestStartedAt = 0) =>
      quoteResult(100, requestStartedAt, ticker) as never
    );
    const record = vi.fn((ticker: string) => ticker === 'AAPL');

    await expect(refreshTrackedQuotes(['AAPL', 'MSFT'], 654, record)).resolves.toEqual({ updatedCount: 1, skipped: false });
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('skips unavailable provider results and returns zero for an empty ticker list', async () => {
    const record = vi.fn().mockReturnValue(true);
    await expect(refreshTrackedQuotes([], 789, record)).resolves.toEqual({ updatedCount: 0, skipped: true });
    expect(fetchLivePriceFromProviders).not.toHaveBeenCalled();

    vi.mocked(fetchLivePriceFromProviders).mockResolvedValue({
      price: null,
      sourceName: '',
      updatedAt: null,
      requestStartedAt: 790,
      requestSequence: 1,
      quoteDetails: null,
      error: 'Quote unavailable'
    } as never);
    await expect(refreshTrackedQuotes(['TSLA'], 790, record)).resolves.toEqual({ updatedCount: 0, skipped: false });
    expect(record).not.toHaveBeenCalled();
  });

  it('does not let a manual refresh inherit an in-flight automatic bootstrap request', async () => {
    let resolveInitial!: (value: ReturnType<typeof quoteResult>) => void;
    vi.mocked(fetchLivePriceFromProviders)
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveInitial = (value) => resolve(value as never);
      }) as never)
      .mockImplementationOnce(async (ticker, requestStartedAt = 0) =>
        quoteResult(205, requestStartedAt, ticker) as never
      );
    const record = vi.fn().mockReturnValue(true);

    const scheduled = refreshTrackedQuotes(['AAPL'], 100, record, false, 'admin:1');
    await Promise.resolve();
    const manual = refreshTrackedQuotes(['AAPL'], 200, record, true, 'admin:1');
    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(1);

    resolveInitial(quoteResult(200, 100, 'AAPL'));
    await expect(Promise.all([scheduled, manual])).resolves.toEqual([
      { updatedCount: 1, skipped: false },
      { updatedCount: 1, skipped: false }
    ]);
    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(2);
    expect(fetchLivePriceFromProviders).toHaveBeenNthCalledWith(
      2, 'AAPL', 200, true, { preferRestSnapshot: true }
    );
  });

  it('suppresses successful scheduled snapshots briefly but lets manual refresh bypass the guard', async () => {
    vi.mocked(fetchLivePriceFromProviders).mockImplementation(async (ticker, requestStartedAt = 0) =>
      quoteResult(180, requestStartedAt, ticker) as never
    );
    const record = vi.fn().mockReturnValue(true);
    let now = 1_000;

    await expect(refreshTrackedQuotes(['AAPL', 'MSFT'], 1000, record, false, 'admin:1', () => now))
      .resolves.toEqual({ updatedCount: 2, skipped: false });
    await expect(refreshTrackedQuotes(['AAPL', 'MSFT'], 2000, record, false, 'admin:1', () => now))
      .resolves.toEqual({ updatedCount: 0, skipped: true });

    await expect(refreshTrackedQuotes(['MSFT', 'AAPL'], 3000, record, true, 'admin:1', () => now))
      .resolves.toEqual({ updatedCount: 2, skipped: false });
    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(4);
    expect(fetchLivePriceFromProviders).toHaveBeenNthCalledWith(
      3, 'MSFT', 3000, true, { preferRestSnapshot: true }
    );
    expect(record).toHaveBeenCalledTimes(4);

    now += 60_001;
    await expect(refreshTrackedQuotes(['AAPL'], 4000, record, false, 'admin:1', () => now))
      .resolves.toEqual({ updatedCount: 1, skipped: false });
    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(5);
  });

  it('shortens an existing healthy-stream success cache when q drops to REST fallback', async () => {
    let nextPrice = 181;
    vi.mocked(fetchLivePriceFromProviders).mockImplementation(async (ticker, requestStartedAt = 0) =>
      quoteResult(nextPrice++, requestStartedAt, ticker) as never
    );
    const record = vi.fn().mockReturnValue(true);
    let now = 1_000;

    await expect(refreshTrackedQuotes(
      ['AAPL'], now, record, false, 'admin:q-transition', () => now
    )).resolves.toEqual({ updatedCount: 1, skipped: false });

    // The first request was made while q was healthy, so its success cache
    // initially has 60 seconds remaining.
    now += 15_000;
    await expect(refreshTrackedQuotes(
      ['AAPL'], now, record, false, 'admin:q-transition', () => now,
      QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
    )).resolves.toEqual({ updatedCount: 1, skipped: false });

    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(2);
    expect(record.mock.calls.map((call) => call[1])).toEqual([181, 182]);
  });

  it('refreshes successful REST fallback quotes on the next selected quote cycle', async () => {
    let nextPrice = 191;
    vi.mocked(fetchLivePriceFromProviders).mockImplementation(async (ticker, requestStartedAt = 0) =>
      quoteResult(nextPrice++, requestStartedAt, ticker) as never
    );
    const record = vi.fn().mockReturnValue(true);
    let now = 1_000;

    await expect(refreshTrackedQuotes(
      ['AAPL'], now, record, false, 'admin:rest-fallback', () => now,
      QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
    )).resolves.toEqual({ updatedCount: 1, skipped: false });

    // The supported scheduler cadence is at least 15 seconds. A successful
    // REST fallback must not be hidden by the healthy-WebSocket 60-second cache.
    now += 15_000;
    await expect(refreshTrackedQuotes(
      ['AAPL'], now, record, false, 'admin:rest-fallback', () => now,
      QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
    )).resolves.toEqual({ updatedCount: 1, skipped: false });

    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls.map((call) => call[1])).toEqual([191, 192]);
  });

  it('only requests newly added tickers after the initial load', async () => {
    vi.mocked(fetchLivePriceFromProviders).mockImplementation(async (ticker, requestStartedAt = 0) =>
      quoteResult(190, requestStartedAt, ticker) as never
    );
    const record = vi.fn().mockReturnValue(true);

    await refreshTrackedQuotes(['AAPL', 'MSFT'], 100, record);
    await expect(refreshTrackedQuotes(['AAPL', 'MSFT', 'NVDA'], 200, record))
      .resolves.toEqual({ updatedCount: 1, skipped: false });

    expect(vi.mocked(fetchLivePriceFromProviders).mock.calls.map(([ticker]) => ticker))
      .toEqual(['AAPL', 'MSFT', 'NVDA']);
  });

  it('retries a failed snapshot after its cooldown instead of caching the rejection for the page lifetime', async () => {
    vi.mocked(fetchLivePriceFromProviders)
      .mockRejectedValueOnce(new Error('429 rate limited'))
      .mockResolvedValueOnce(quoteResult(190, 31_101, 'AAPL') as never);
    const record = vi.fn().mockReturnValue(true);
    let now = 1_000;

    await expect(refreshTrackedQuotes(['AAPL'], 100, record, false, 'admin:1', () => now))
      .resolves.toEqual({ updatedCount: 0, skipped: false });
    await expect(refreshTrackedQuotes(['AAPL'], 200, record, false, 'admin:1', () => now))
      .resolves.toEqual({ updatedCount: 0, skipped: true });
    now += 30_001;
    await expect(refreshTrackedQuotes(['AAPL'], 31_101, record, false, 'admin:1', () => now))
      .resolves.toEqual({ updatedCount: 1, skipped: false });
    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledOnce();
  });

  it('isolates per-symbol failures and account-session quote guards', async () => {
    vi.mocked(fetchLivePriceFromProviders).mockImplementation(async (ticker, requestStartedAt = 0) => {
      if (ticker === 'BAD') throw new Error('Network unavailable');
      return quoteResult(200, requestStartedAt, ticker) as never;
    });
    const record = vi.fn().mockReturnValue(true);

    await expect(refreshTrackedQuotes(['BAD', 'GOOD'], 100, record, false, 'admin:1'))
      .resolves.toEqual({ updatedCount: 1, skipped: false });
    await expect(refreshTrackedQuotes(['GOOD'], 200, record, false, 'admin:2'))
      .resolves.toEqual({ updatedCount: 1, skipped: false });
    await expect(refreshTrackedQuotes(['GOOD'], 300, record, false, 'admin:1'))
      .resolves.toEqual({ updatedCount: 0, skipped: true });
    expect(fetchLivePriceFromProviders).toHaveBeenCalledTimes(3);
  });
});
