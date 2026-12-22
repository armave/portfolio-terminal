import { describe, expect, it, vi } from 'vitest';
import { createYahooDeepDataCache } from './yahooDeepDataCache';

function createMetricRecorder() {
  return vi.fn<(metric: string, details: Record<string, unknown>) => void>();
}

describe('Yahoo deep-data cache', () => {
  it('normalizes symbols, caches successful results, and expires them after six hours', async () => {
    let now = 1_000;
    const fetchData = vi.fn(async (symbol: string) => ({
      symbol,
      analystTargets: { median: 210 }
    }));
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder(),
      now: () => now
    });

    const first = await client.fetch(' aapl ');
    const cached = await client.fetch('AAPL');
    expect(first).toMatchObject({ symbol: 'AAPL' });
    expect(cached).toBe(first);
    expect(fetchData).toHaveBeenCalledTimes(1);
    expect(fetchData.mock.calls[0].slice(0, 2)).toEqual(['AAPL', false]);

    now += 6 * 60 * 60 * 1000;
    const refreshed = await client.fetch('AAPL');
    expect(refreshed).toMatchObject({ symbol: 'AAPL' });
    expect(fetchData).toHaveBeenCalledTimes(2);
  });

  it('honors the Worker fresh-until time and retries stale fallback values after five minutes', async () => {
    let now = 1_000;
    const fetchData = vi.fn()
      .mockResolvedValueOnce({
        symbol: 'AAPL',
        cacheMetadata: {
          provider: 'yahoo_deep',
          fetchedAt: now,
          freshUntil: now + 6 * 60 * 60 * 1000,
          staleUntil: now + 24 * 60 * 60 * 1000,
          freshness: 'fresh'
        }
      })
      .mockResolvedValueOnce({
        symbol: 'AAPL',
        cacheMetadata: {
          provider: 'yahoo_deep',
          fetchedAt: now,
          freshUntil: now - 1,
          staleUntil: now + 18 * 60 * 60 * 1000,
          freshness: 'stale'
        }
      })
      .mockResolvedValueOnce({
        symbol: 'AAPL',
        cacheMetadata: {
          provider: 'yahoo_deep',
          fetchedAt: now + 6 * 60 * 60 * 1000 + 5 * 60 * 1000,
          freshUntil: now + 12 * 60 * 60 * 1000,
          staleUntil: now + 30 * 60 * 60 * 1000,
          freshness: 'fresh'
        }
      });
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder(),
      now: () => now
    });

    await client.fetch('AAPL');
    now += 6 * 60 * 60 * 1000;
    const stale = await client.fetch('AAPL', true);
    expect(stale).toMatchObject({ cacheMetadata: { freshness: 'stale' } });
    await client.fetch('AAPL');
    expect(fetchData).toHaveBeenCalledTimes(2);

    now += 5 * 60 * 1000;
    const refreshed = await client.fetch('AAPL');
    expect(refreshed).toMatchObject({ cacheMetadata: { freshness: 'fresh' } });
    expect(fetchData).toHaveBeenCalledTimes(3);
  });

  it('seeds the cache from successful batch items and ignores invalid or provider-error items', async () => {
    const fetchData = vi.fn(async (symbol: string) => ({ symbol, fresh: true }));
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });

    client.remember([
      { symbol: ' aapl ', source: 'batch' },
      { symbol: 'MSFT', error: 'unavailable' },
      { symbol: 42, source: 'invalid' },
      null
    ]);

    await expect(client.fetch('AAPL')).resolves.toEqual({ symbol: ' aapl ', source: 'batch' });
    await client.fetch('MSFT');
    expect(fetchData).toHaveBeenCalledTimes(1);
    expect(fetchData.mock.calls[0].slice(0, 2)).toEqual(['MSFT', false]);
  });

  it('shares one in-flight request for the same symbol but does not block other symbols', async () => {
    let resolveAapl!: (value: unknown) => void;
    const fetchData = vi.fn((symbol: string) => {
      if (symbol === 'AAPL') return new Promise<unknown>((resolve) => { resolveAapl = resolve; });
      return Promise.resolve({ symbol });
    });
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });

    const first = client.fetch('AAPL');
    const second = client.fetch(' aapl ');
    const msft = client.fetch('MSFT');

    expect(fetchData).toHaveBeenCalledTimes(2);
    const payload = { symbol: 'AAPL', value: 1 };
    resolveAapl(payload);
    await expect(Promise.all([first, second, msft])).resolves.toEqual([payload, payload, { symbol: 'MSFT' }]);
  });

  it('forced refresh bypasses cached data and sends the force flag to the transport', async () => {
    const fetchData = vi.fn()
      .mockResolvedValueOnce({ symbol: 'AAPL', value: 1 })
      .mockResolvedValueOnce({ symbol: 'AAPL', value: 2 });
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });

    await client.fetch('AAPL');
    await expect(client.fetch('AAPL', true)).resolves.toEqual({ symbol: 'AAPL', value: 2 });
    await expect(client.fetch('AAPL')).resolves.toEqual({ symbol: 'AAPL', value: 2 });
    expect(fetchData.mock.calls.map(([symbol, force]) => [symbol, force])).toEqual([
      ['AAPL', false],
      ['AAPL', true]
    ]);
  });

  it('lets one consumer abort without cancelling another subscriber', async () => {
    let resolveResponse!: (value: unknown) => void;
    let transportSignal: AbortSignal | undefined;
    const fetchData = vi.fn((_symbol: string, _force: boolean, signal?: AbortSignal) => {
      transportSignal = signal;
      return new Promise<unknown>((resolve) => { resolveResponse = resolve; });
    });
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });
    const firstController = new AbortController();
    const secondController = new AbortController();

    const first = client.fetch('AAPL', false, firstController.signal);
    const second = client.fetch(' aapl ', false, secondController.signal);
    await Promise.resolve();

    firstController.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(transportSignal?.aborted).toBe(false);

    const payload = { symbol: 'AAPL', analystTargets: { median: 200 } };
    resolveResponse(payload);
    await expect(second).resolves.toBe(payload);
    expect(fetchData).toHaveBeenCalledTimes(1);
  });

  it('aborts transport when the last subscriber cancels and allows an immediate retry', async () => {
    let transportSignal: AbortSignal | undefined;
    const fetchData = vi.fn()
      .mockImplementationOnce((_symbol: string, _force: boolean, signal?: AbortSignal) => {
        if (!signal) throw new Error('Expected an abort signal for this subscriber.');
        transportSignal = signal;
        return new Promise<unknown>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      })
      .mockResolvedValueOnce({ symbol: 'AAPL', retry: true });
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });
    const controller = new AbortController();
    const pending = client.fetch('AAPL', false, controller.signal);
    await Promise.resolve();

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(transportSignal?.aborted).toBe(true);

    await expect(client.fetch('AAPL')).resolves.toMatchObject({ retry: true });
    expect(fetchData).toHaveBeenCalledTimes(2);
  });

  it('does not join an in-flight request on force or let an older response overwrite the forced result', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const fetchData = vi.fn(() => new Promise<unknown>((resolve) => { resolvers.push(resolve); }));
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });

    const olderRequest = client.fetch('AAPL');
    const forcedRequest = client.fetch('AAPL', true);
    expect(fetchData).toHaveBeenCalledTimes(2);

    const forcedPayload = { symbol: 'AAPL', value: 2 };
    resolvers[1](forcedPayload);
    await expect(forcedRequest).resolves.toBe(forcedPayload);

    const olderPayload = { symbol: 'AAPL', value: 1 };
    resolvers[0](olderPayload);
    await expect(olderRequest).resolves.toBe(olderPayload);
    await expect(client.fetch('AAPL')).resolves.toBe(forcedPayload);
    expect(fetchData).toHaveBeenCalledTimes(2);
  });

  it('does not cache provider errors or rejected requests, allowing later retries', async () => {
    const fetchData = vi.fn()
      .mockResolvedValueOnce({ symbol: 'AAPL', error: 'Yahoo unavailable' })
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({ symbol: 'AAPL', value: 3 });
    const recordMetric = createMetricRecorder();
    const client = createYahooDeepDataCache({ fetchData, recordMetric });

    await expect(client.fetch('AAPL')).resolves.toMatchObject({ error: 'Yahoo unavailable' });
    await expect(client.fetch('AAPL')).rejects.toThrow('network unavailable');
    await expect(client.fetch('AAPL')).resolves.toEqual({ symbol: 'AAPL', value: 3 });
    expect(fetchData).toHaveBeenCalledTimes(3);
    expect(recordMetric).toHaveBeenCalledWith('provider_failure', expect.objectContaining({ operation: 'deep_data' }));
    expect(recordMetric).toHaveBeenCalledWith('provider_request', expect.objectContaining({ operation: 'deep_data', success: true }));
  });

  it('clear removes cached and in-flight entries and prevents an older response from repopulating cache', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const fetchData = vi.fn(() => new Promise<unknown>((resolve) => { resolvers.push(resolve); }));
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });

    const oldRequest = client.fetch('AAPL');
    client.clear();
    const freshRequest = client.fetch('AAPL');
    expect(fetchData).toHaveBeenCalledTimes(2);

    const freshPayload = { symbol: 'AAPL', value: 2 };
    resolvers[1](freshPayload);
    await expect(freshRequest).resolves.toBe(freshPayload);

    const stalePayload = { symbol: 'AAPL', value: 1 };
    resolvers[0](stalePayload);
    await expect(oldRequest).resolves.toBe(stalePayload);
    await expect(client.fetch('AAPL')).resolves.toBe(freshPayload);
    expect(fetchData).toHaveBeenCalledTimes(2);
  });

  it('returns null without sending requests for an empty symbol', async () => {
    const fetchData = vi.fn(async () => ({ symbol: 'AAPL' }));
    const client = createYahooDeepDataCache({
      fetchData,
      recordMetric: createMetricRecorder()
    });

    await expect(client.fetch('  ')).resolves.toBeNull();
    expect(fetchData).not.toHaveBeenCalled();
  });
});
