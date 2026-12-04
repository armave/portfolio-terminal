import { beforeEach, describe, expect, it, vi } from 'vitest';
import { proxyFetch } from './api';
import { fetchTradeNetHistoricalFxRates } from './tradeNetHistoricalFxProvider';
import { normalizeTradeNetHistoricalFxResponse } from './tradeNetHistoricalFx';

vi.mock('./api', () => ({ proxyFetch: vi.fn() }));

const proxyFetchMock = vi.mocked(proxyFetch);
const request = {
  baseCurrency: 'USD',
  currencies: ['EUR', 'AMD'],
  requestedDate: '2026-12-03',
  source: 'ECB'
};
const receivedAt = Date.parse('2026-12-04T08:00:00.000Z');

function createBatch() {
  return normalizeTradeNetHistoricalFxResponse({
    rates: { EUR: 0.92, AMD: null },
    details: {
      EUR: { rate: 0.92, date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] },
      AMD: { rate: null, date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] }
    }
  }, request, receivedAt);
}

describe('TradeNet historical FX client adapter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('batches the requested currencies and returns a revalidated date-only response', async () => {
    proxyFetchMock.mockResolvedValue({
      ok: true,
      provider: 'Freedom TradeNet',
      data: createBatch()
    });
    const signal = new AbortController().signal;
    const result = await fetchTradeNetHistoricalFxRates(request, { signal });
    expect(proxyFetchMock).toHaveBeenCalledWith('freedom-fx-rates', {
      baseCurrency: 'USD',
      currencies: 'EUR,AMD',
      date: '2026-12-03',
      source: 'ECB'
    }, { signal });
    expect(result.rates[0]).toMatchObject({
      quoteCurrency: 'EUR', direction: 'BASE_TO_QUOTE',
      effectiveDate: '2026-12-03', rate: 0.92, quality: 'complete'
    });
    expect(result.rates[1]).toMatchObject({
      quoteCurrency: 'AMD', rate: null, status: 'unavailable', quality: 'unavailable'
    });
  });

  it('rejects malformed request input before making a network request', async () => {
    await expect(fetchTradeNetHistoricalFxRates({
      baseCurrency: 'USD',
      currencies: ['EUR', 'EUR'],
      requestedDate: '2026-12-03'
    })).rejects.toThrow(/valid base currency/i);
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it('rejects a mismatched Worker envelope or rate batch', async () => {
    proxyFetchMock.mockResolvedValue({
      ok: true,
      provider: 'Freedom TradeNet',
      data: { ...createBatch(), baseCurrency: 'EUR' }
    });
    await expect(fetchTradeNetHistoricalFxRates(request)).rejects.toThrow(/did not match/i);
  });

  it('does not retry rate-limit/provider errors in the client', async () => {
    proxyFetchMock.mockRejectedValue(new Error('Rate limit exceeded'));
    await expect(fetchTradeNetHistoricalFxRates(request)).rejects.toThrow('Rate limit exceeded');
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  });
});
