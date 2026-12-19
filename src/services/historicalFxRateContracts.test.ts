import { describe, expect, it } from 'vitest';
import { normalizeHistoricalFxRateBatch, type HistoricalFxRateBatch } from './historicalFxRateContracts';

const request = {
  baseCurrency: 'USD',
  currencies: ['EUR', 'AMD'],
  requestedDate: '2026-12-03',
  source: 'ECB'
};
const receivedAt = Date.parse('2026-12-03T08:00:00.000Z');

function createBatch(): HistoricalFxRateBatch {
  return {
    provider: 'TRADENET', baseCurrency: 'USD', requestedDate: '2026-12-03',
    requestedSource: 'ECB', receivedAt, quality: 'complete', issues: [],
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
        requestedDate: '2026-12-03', effectiveDate: '2026-12-02', rate: 390,
        sources: ['ECB'], sourceTitles: ['European Central Bank'], receivedAt,
        status: 'available', quality: 'complete', freshness: 'carried-forward',
        carriedForward: true, issues: []
      }
    ]
  };
}

describe('historical FX browser contract', () => {
  it('preserves exact pair direction and effective dates without inventing observedAt', () => {
    const batch = normalizeHistoricalFxRateBatch(createBatch(), request, receivedAt + 1);
    expect(batch).toMatchObject({
      provider: 'TRADENET', baseCurrency: 'USD', requestedDate: '2026-12-03',
      requestedSource: 'ECB', quality: 'complete',
      rates: [
        { quoteCurrency: 'EUR', direction: 'BASE_TO_QUOTE', rate: 0.92, effectiveDate: '2026-12-03', freshness: 'same-date' },
        { quoteCurrency: 'AMD', direction: 'BASE_TO_QUOTE', rate: 390, effectiveDate: '2026-12-02', freshness: 'carried-forward', carriedForward: true }
      ]
    });
    expect(batch?.rates[0]).not.toHaveProperty('observedAt');
  });

  it('retains null unavailable values instead of coercing them to zero', () => {
    const raw = createBatch();
    raw.rates[1] = {
      ...raw.rates[1], rate: null, status: 'unavailable', quality: 'unavailable',
      freshness: 'unavailable', effectiveDate: null, carriedForward: null
    };
    raw.quality = 'partial';
    const batch = normalizeHistoricalFxRateBatch(raw, request, receivedAt + 1);
    expect(batch?.rates[1]).toMatchObject({
      quoteCurrency: 'AMD', rate: null, status: 'unavailable',
      quality: 'unavailable', freshness: 'unavailable'
    });
    expect(batch?.rates[1].rate).not.toBe(0);
  });

  it('downgrades incomplete provenance and withholds future effective dates', () => {
    const raw = createBatch();
    raw.rates[0] = { ...raw.rates[0], sources: [], sourceTitles: [] };
    raw.rates[1] = { ...raw.rates[1], effectiveDate: '2026-12-04', carriedForward: false };
    const batch = normalizeHistoricalFxRateBatch(raw, request, receivedAt + 1);
    expect(batch?.quality).toBe('partial');
    expect(batch?.rates[0]).toMatchObject({ rate: 0.92, quality: 'partial', freshness: 'unknown' });
    expect(batch?.rates[1]).toMatchObject({ rate: null, effectiveDate: null, status: 'unavailable', quality: 'partial' });
  });

  it('rejects pair, date, source, direction and receipt mismatches', () => {
    const raw = createBatch();
    expect(normalizeHistoricalFxRateBatch(raw, { ...request, currencies: ['EUR', 'RUB'] }, receivedAt + 1)).toBeNull();
    expect(normalizeHistoricalFxRateBatch({ ...raw, requestedDate: '2026-12-02' }, request, receivedAt + 1)).toBeNull();
    expect(normalizeHistoricalFxRateBatch({ ...raw, requestedSource: null }, request, receivedAt + 1)).toBeNull();
    const wrongDirection = createBatch();
    wrongDirection.rates[0] = { ...wrongDirection.rates[0], direction: 'QUOTE_TO_BASE' as 'BASE_TO_QUOTE' };
    expect(normalizeHistoricalFxRateBatch(wrongDirection, request, receivedAt + 1)).toBeNull();
    const wrongReceipt = createBatch();
    wrongReceipt.rates[0] = { ...wrongReceipt.rates[0], receivedAt: receivedAt + 1 };
    expect(normalizeHistoricalFxRateBatch(wrongReceipt, request, receivedAt + 1)).toBeNull();
  });

  it('rejects future/malformed receipt timestamps and zero or negative rates', () => {
    expect(normalizeHistoricalFxRateBatch(createBatch(), request, receivedAt - 120_000)).toBeNull();
    expect(normalizeHistoricalFxRateBatch({ ...createBatch(), receivedAt: Number.NaN }, request, receivedAt + 1)).toBeNull();
    const invalidRate = createBatch();
    invalidRate.rates[0] = { ...invalidRate.rates[0], rate: 0 };
    expect(normalizeHistoricalFxRateBatch(invalidRate, request, receivedAt + 1)?.rates[0])
      .toMatchObject({ rate: null, status: 'unavailable', quality: 'partial' });
  });
});
