import { beforeEach, describe, expect, it, vi } from 'vitest';
import { proxyFetch } from './api';
import { fetchTradeNetHistoricalFxRates } from './tradeNetHistoricalFxProvider';
import type { HistoricalFxRateBatch } from './historicalFxRateContracts';

vi.mock('./api', () => ({ proxyFetch: vi.fn() }));
const proxyFetchMock = vi.mocked(proxyFetch);
const request = { baseCurrency: 'USD', currencies: ['EUR', 'AMD'], requestedDate: '2026-12-03', source: 'ECB' };
const receivedAt = Date.parse('2026-12-03T08:00:00.000Z');

function createBatch(): HistoricalFxRateBatch {
  return {
    provider: 'TRADENET', baseCurrency: 'USD', requestedDate: '2026-12-03',
    requestedSource: 'ECB', receivedAt, quality: 'partial', issues: [],
    rates: [
      {
        baseCurrency: 'USD', quoteCurrency: 'EUR', direction: 'BASE_TO_QUOTE',
        requestedDate: '2026-12-03', effectiveDate: '2026-12-03', rate: 0.92,
        sources: ['ECB'], sourceTitles: ['European Central Bank'], receivedAt,
        status: 'available', quality: 'complete', freshness: 'same-date',
        carriedForward: false, issues: []
      },
      {
        baseCurrency: 'USD', quoteCurrency: 'AMD', direction: 'BASE_TO_QUOTE',
        requestedDate: '2026-12-03', effectiveDate: null, rate: null,
        sources: ['ECB'], sourceTitles: ['European Central Bank'], receivedAt,
        status: 'unavailable', quality: 'unavailable', freshness: 'unavailable',
        carriedForward: null, issues: []
      }
    ]
  };
}

describe('TradeNet historical FX client adapter', () => {
  beforeEach(() => vi.clearAllMocks());
  it('batches currencies and revalidates the date-only response', async () => {
    proxyFetchMock.mockResolvedValue({ ok: true, provider: 'Freedom TradeNet', data: createBatch() });
    const signal = new AbortController().signal;
    const result = await fetchTradeNetHistoricalFxRates(request, { signal });
    expect(proxyFetchMock).toHaveBeenCalledWith('freedom-fx-rates', {
      baseCurrency: 'USD', currencies: 'EUR,AMD', date: '2026-12-03', source: 'ECB'
    }, { signal });
    expect(result.rates[0]).toMatchObject({ quoteCurrency: 'EUR', direction: 'BASE_TO_QUOTE', rate: 0.92, quality: 'complete' });
    expect(result.rates[1]).toMatchObject({ quoteCurrency: 'AMD', rate: null, status: 'unavailable', quality: 'unavailable' });
  });

  it('rejects malformed input before network access', async () => {
    await expect(fetchTradeNetHistoricalFxRates({
      baseCurrency: 'USD', currencies: ['EUR', 'EUR'], requestedDate: '2026-12-03'
    })).rejects.toThrow(/valid base currency/i);
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it('preserves Worker cache/archive metadata for bounded on-demand backfill pacing', async () => {
    proxyFetchMock.mockResolvedValue({
      ok: true,
      provider: 'Freedom TradeNet',
      cached: true,
      archived: true,
      data: createBatch()
    });
    const result = await fetchTradeNetHistoricalFxRates(request);
    expect(result).toMatchObject({ cacheHit: true, archived: true });
  });

  it('rejects a mismatched Worker envelope or response batch', async () => {
    proxyFetchMock.mockResolvedValue({
      ok: true, provider: 'Freedom TradeNet', data: { ...createBatch(), baseCurrency: 'EUR' }
    });
    await expect(fetchTradeNetHistoricalFxRates(request)).rejects.toThrow(/did not match/i);
  });

  it('does not retry rate-limit/provider errors in the client', async () => {
    proxyFetchMock.mockRejectedValue(new Error('Rate limit exceeded'));
    await expect(fetchTradeNetHistoricalFxRates(request)).rejects.toThrow('Rate limit exceeded');
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  });
});
