import { describe, expect, it } from 'vitest';
import {
  normalizeHistoricalFxRateBatch,
  normalizeTradeNetHistoricalFxResponse
} from './tradeNetHistoricalFx';

const request = {
  baseCurrency: 'USD',
  currencies: ['EUR', 'AMD'],
  requestedDate: '2026-12-03'
};
const receivedAt = Date.parse('2026-12-04T08:00:00.000Z');

describe('TradeNet historical FX date-only contract', () => {
  it('preserves exact pair direction, source provenance and previous-day effective dates', () => {
    const result = normalizeTradeNetHistoricalFxResponse({
      rates: { EUR: '0.92', AMD: '390' },
      details: {
        EUR: { rate: 0.92, date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] },
        AMD: { rate: 390, date: '2026-12-02', sources: ['CBR', 'ECB'], sourceTitles: ['Central Bank of Russia', 'European Central Bank'] }
      }
    }, request, receivedAt);

    expect(result).toMatchObject({
      provider: 'TRADENET',
      baseCurrency: 'USD',
      requestedDate: '2026-12-03',
      quality: 'complete',
      rates: [
        {
          baseCurrency: 'USD', quoteCurrency: 'EUR', direction: 'BASE_TO_QUOTE',
          requestedDate: '2026-12-03', effectiveDate: '2026-12-03', rate: 0.92,
          sources: ['ECB'], sourceTitles: ['European Central Bank'], receivedAt,
          status: 'available', quality: 'complete', freshness: 'same-date', carriedForward: false
        },
        {
          quoteCurrency: 'AMD', effectiveDate: '2026-12-02', rate: 390,
          sources: ['CBR', 'ECB'], quality: 'complete', freshness: 'carried-forward', carriedForward: true
        }
      ]
    });
    expect(result?.rates[0]).not.toHaveProperty('observedAt');
  });

  it('keeps N/A and null rates unavailable rather than replacing them with zero', () => {
    const result = normalizeTradeNetHistoricalFxResponse({
      rates: { EUR: 'N/A', AMD: null },
      details: {
        EUR: { rate: 'N/A', date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] },
        AMD: { rate: null, date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] }
      }
    }, request, receivedAt);
    expect(result?.quality).toBe('unavailable');
    expect(result?.rates.map((rate) => rate.rate)).toEqual([null, null]);
    expect(result?.rates.map((rate) => rate.quality)).toEqual(['unavailable', 'unavailable']);
  });

  it('marks incomplete provenance or missing/future effective dates partial', () => {
    const result = normalizeTradeNetHistoricalFxResponse({
      rates: { EUR: 0.92, AMD: 390 },
      details: {
        EUR: { rate: 0.92, sources: ['ECB'], sourceTitles: ['European Central Bank'] },
        AMD: { rate: 390, date: '2026-12-04', sources: ['ECB'], sourceTitles: ['European Central Bank'] }
      }
    }, request, receivedAt);
    expect(result?.quality).toBe('partial');
    expect(result?.rates[0]).toMatchObject({ rate: 0.92, effectiveDate: null, quality: 'partial', freshness: 'unknown' });
    expect(result?.rates[1]).toMatchObject({ rate: null, effectiveDate: null, quality: 'partial', status: 'unavailable' });
  });

  it('withholds conflicting summary/detail rates and rejects unverified request and response envelopes', () => {
    const result = normalizeTradeNetHistoricalFxResponse({
      rates: { EUR: 0.92, AMD: 390 },
      details: {
        EUR: { rate: 0.93, date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] },
        AMD: { rate: 390, date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] }
      }
    }, request, receivedAt);
    expect(result?.rates[0]).toMatchObject({ rate: null, quality: 'partial' });
    expect(normalizeTradeNetHistoricalFxResponse({ error: 'rejected' }, request, receivedAt)).toBeNull();
    expect(normalizeTradeNetHistoricalFxResponse({ rates: {} }, { ...request, requestedDate: '2026-02-30' }, receivedAt)).toBeNull();
  });

  it('revalidates a worker batch against the exact pair, date, source and receipt time', () => {
    const batch = normalizeTradeNetHistoricalFxResponse({
      rates: { EUR: 0.92, AMD: 390 },
      details: {
        EUR: { rate: 0.92, date: '2026-12-03', sources: ['ECB'], sourceTitles: ['European Central Bank'] },
        AMD: { rate: 390, date: '2026-12-02', sources: ['CBR'], sourceTitles: ['Central Bank of Russia'] }
      }
    }, request, receivedAt);
    expect(normalizeHistoricalFxRateBatch(batch, request, receivedAt + 1)).toMatchObject({
      quality: 'complete',
      rates: [{ quoteCurrency: 'EUR', rate: 0.92 }, { quoteCurrency: 'AMD', carriedForward: true }]
    });
    expect(normalizeHistoricalFxRateBatch(batch, { ...request, currencies: ['EUR', 'RUB'] }, receivedAt + 1)).toBeNull();
    expect(normalizeHistoricalFxRateBatch(batch, request, receivedAt + 120_000)).toBeNull();
  });
});
