import { describe, expect, it } from 'vitest';
import {
  collectPerformanceHistoricalFxRequests,
  createPerformanceHistoricalFxConverter,
  getMissingPerformanceHistoricalFxRequests
} from './historicalFx';
import type { HistoricalFxRateBatch } from '../../services/historicalFxRateContracts';

const DATE = '2026-01-02';
const TIMESTAMP = Date.parse('2026-01-02T01:00:00.000Z');

function batch(
  quoteCurrency: string,
  rate: number,
  overrides: Record<string, unknown> = {}
): HistoricalFxRateBatch {
  return {
    provider: 'TRADENET',
    baseCurrency: 'USD',
    requestedDate: DATE,
    requestedSource: null,
    receivedAt: TIMESTAMP,
    quality: 'complete',
    issues: [],
    rates: [{
      baseCurrency: 'USD',
      quoteCurrency,
      direction: 'BASE_TO_QUOTE',
      requestedDate: DATE,
      effectiveDate: DATE,
      rate,
      sources: ['ECB'],
      sourceTitles: ['European Central Bank'],
      receivedAt: TIMESTAMP,
      status: 'available',
      quality: 'complete',
      freshness: 'same-date',
      carriedForward: false,
      issues: [],
      ...overrides
    }]
  };
}

describe('performance historical FX boundary', () => {
  it('groups foreign event currencies by exact UTC date and excludes USD', () => {
    const events = [
      { type: 'cash.deposit', currency: 'EUR', effectiveAt: TIMESTAMP },
      { type: 'cash.withdrawal', currency: 'USD', effectiveAt: TIMESTAMP },
      { type: 'trade.buy', currency: 'AMD', feeCurrency: 'EUR', fees: 2, effectiveAt: TIMESTAMP }
    ] as never[];
    const requests = collectPerformanceHistoricalFxRequests(events, [], TIMESTAMP - 1, TIMESTAMP + 1, true);
    expect(requests).toEqual([{
      baseCurrency: 'USD',
      currencies: ['AMD', 'EUR'],
      requestedDate: DATE
    }]);
    expect(collectPerformanceHistoricalFxRequests(events, [], TIMESTAMP - 1, TIMESTAMP + 1, false)).toEqual([{
      baseCurrency: 'USD',
      currencies: ['EUR'],
      requestedDate: DATE
    }]);
  });

  it('converts quote-currency amounts by dividing by the USD-to-quote rate without intermediate rounding', () => {
    const convert = createPerformanceHistoricalFxConverter([
      batch('EUR', 0.92),
      batch('AMD', 392.45123)
    ]);
    expect(convert(92, 'EUR', TIMESTAMP)).toBeCloseTo(100, 12);
    expect(convert(392.45123, 'AMD', TIMESTAMP)).toBeCloseTo(1, 12);
    expect(convert(10, 'USD', TIMESTAMP)).toBe(10);
  });

  it('rejects carried-forward, partial, missing and conflicting rates', () => {
    const carried = batch('EUR', 0.92, {
      effectiveDate: '2026-01-01',
      freshness: 'carried-forward',
      carriedForward: true
    });
    const partial = batch('AMD', 390, { quality: 'partial' });
    const conflicting = batch('EUR', 0.93);
    const batches = [carried, partial, batch('EUR', 0.92), conflicting];
    const requests = [{ baseCurrency: 'USD' as const, currencies: ['EUR', 'AMD'], requestedDate: DATE }];
    expect(getMissingPerformanceHistoricalFxRequests(requests, batches)).toEqual(requests);
    expect(createPerformanceHistoricalFxConverter(batches)(92, 'EUR', TIMESTAMP)).toBeNull();
    expect(createPerformanceHistoricalFxConverter([carried])(92, 'EUR', TIMESTAMP)).toBeNull();
  });

  it('re-requests only the currencies without a verified same-date rate', () => {
    const requests = [{ baseCurrency: 'USD' as const, currencies: ['AMD', 'EUR'], requestedDate: DATE }];
    expect(getMissingPerformanceHistoricalFxRequests(requests, [batch('EUR', 0.92)])).toEqual([{
      baseCurrency: 'USD',
      currencies: ['AMD'],
      requestedDate: DATE
    }]);
  });
  it('splits a date with more than twenty currencies into provider-sized requests', () => {
    const currencies = Array.from({ length: 22 }, (_, index) =>
      'A' + String.fromCharCode(65 + index) + 'Z'
    );
    const events = currencies.map(currency => ({
      type: 'cash.deposit',
      currency,
      effectiveAt: TIMESTAMP
    })) as never[];
    const requests = collectPerformanceHistoricalFxRequests(events, [], TIMESTAMP - 1, TIMESTAMP + 1, false);
    expect(requests.map(request => request.currencies.length)).toEqual([20, 2]);
    expect(requests.every(request => request.baseCurrency === 'USD' && request.requestedDate === DATE)).toBe(true);
  });

  it('does not request rates for unrelated position adjustments and rejects out-of-range timestamps', async () => {
    const { getPerformanceHistoricalFxDate } = await import('./historicalFx');
    expect(getPerformanceHistoricalFxDate(Number.MAX_SAFE_INTEGER)).toBeNull();
    const requests = collectPerformanceHistoricalFxRequests([{
      type: 'position.adjustment',
      currency: 'AMD',
      effectiveAt: TIMESTAMP
    }] as never[], [], TIMESTAMP - 1, TIMESTAMP + 1, true);
    expect(requests).toEqual([]);
  });

});
