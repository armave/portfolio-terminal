import { describe, expect, it, vi } from 'vitest';
import {
  createFxRateProviderRegistry,
  findMissingMarketHistoryTimestamps,
  getFxConversionRate,
  isFxRateUsableForConversion,
  normalizeFxRate,
  normalizeInstrumentIdentity,
  normalizeMarketHistoryPoints,
  normalizeMarketHistoryResponse,
  normalizeMarketQuoteObservation,
  shouldAcceptMarketObservation
} from './marketDataContracts';

describe('normalizeInstrumentIdentity', () => {
  it('normalizes exchange-qualified symbols without confusing share classes with exchanges', () => {
    expect(normalizeInstrumentIdentity({ symbol: 'aapl.us', assetType: 'equity', quoteCurrency: 'usd' }))
      .toMatchObject({
        instrument: {
          id: 'EQUITY:US:AAPL',
          symbol: 'AAPL',
          exchange: 'US',
          assetType: 'EQUITY',
          quoteCurrency: 'USD'
        },
        issues: []
      });
    expect(normalizeInstrumentIdentity({ symbol: 'brk.b', assetType: 'EQUITY' }).instrument)
      .toMatchObject({ id: 'EQUITY:UNSPECIFIED:BRK.B', symbol: 'BRK.B', exchange: null });
  });

  it('uses an explicit exchange and preserves provider aliases', () => {
    expect(normalizeInstrumentIdentity({
      symbol: 'AAPL',
      exchange: 'nasdaq',
      aliases: ['aapl.us', 'AAPL', ''],
      providerSymbols: { yahoo: 'aapl', freedom: 'AAPL.US' }
    }).instrument).toMatchObject({
      id: 'UNKNOWN:NASDAQ:AAPL',
      exchange: 'NASDAQ',
      aliases: ['AAPL.US'],
      providerSymbols: { YAHOO: 'AAPL', FREEDOM: 'AAPL.US' }
    });
  });

  it('treats malformed alias and provider-symbol containers as issues instead of throwing', () => {
    expect(normalizeInstrumentIdentity({
      symbol: 'AAPL',
      aliases: 'not-an-array' as unknown as string[],
      providerSymbols: ['invalid'] as unknown as Record<string, string>
    })).toMatchObject({
      instrument: { symbol: 'AAPL', aliases: [], providerSymbols: {} },
      issues: [
        'Instrument aliases must be provided as an array.',
        'Provider symbol mappings must be provided as an object.'
      ]
    });
  });

  it('rejects blank or unsafe symbols and does not infer currency from a ticker', () => {
    expect(normalizeInstrumentIdentity({ symbol: '   ' }).instrument).toBeNull();
    expect(normalizeInstrumentIdentity({ symbol: 'AAPL;DROP' }).instrument).toBeNull();
    const result = normalizeInstrumentIdentity({ symbol: 'AAPL', quoteCurrency: 'US' });
    expect(result.instrument?.quoteCurrency).toBeNull();
    expect(result.issues).toContain('Quote currency is invalid; currency remains unknown.');
  });
});

describe('normalizeMarketQuoteObservation', () => {
  const now = Date.parse('2026-11-06T12:00:00.000Z');
  const base = {
    symbol: 'AAPL.US',
    price: '210.25',
    provider: 'yahoo',
    receivedAt: now,
    observedAt: now - 30_000,
    currency: 'USD',
    session: 'REGULAR',
    delayClass: 'LIVE'
  };

  it('keeps observation time independent from receipt time and marks a verified recent quote fresh', () => {
    expect(normalizeMarketQuoteObservation(base, { now }).observation).toMatchObject({
      instrument: { id: 'UNKNOWN:US:AAPL', quoteCurrency: 'USD' },
      price: 210.25,
      provider: 'YAHOO',
      observedAt: now - 30_000,
      receivedAt: now,
      session: 'REGULAR',
      delayClass: 'live',
      freshness: 'fresh',
      quality: 'complete'
    });
  });

  it('normalizes explicit timezone offsets and provider session labels', () => {
    const result = normalizeMarketQuoteObservation({
      symbol: 'AAPL.US',
      price: 210,
      provider: 'test',
      observedAt: '2026-11-06T07:00:00-05:00',
      receivedAt: '2026-11-06T12:00:30Z',
      currency: 'USD',
      delayClass: 'LIVE',
      session: 'POST-MARKET'
    }, { now: Date.parse('2026-11-06T12:00:30Z') });
    expect(result.observation).toMatchObject({
      observedAt: Date.parse('2026-11-06T12:00:00Z'),
      receivedAt: Date.parse('2026-11-06T12:00:30Z'),
      session: 'POST',
      freshness: 'fresh'
    });
  });

  it('preserves an explicitly reported overnight quote session', () => {
    const result = normalizeMarketQuoteObservation({
      ...base,
      session: 'OVERNIGHT-SESSION'
    }, { now });
    expect(result.observation).toMatchObject({
      session: 'OVERNIGHT',
      freshness: 'fresh',
      observedAt: now - 30_000,
      receivedAt: now
    });
  });

  it('never infers fresh/live data from receipt time alone', () => {
    const result = normalizeMarketQuoteObservation({
      ...base, observedAt: null, delayClass: 'unknown'
    }, { now });
    expect(result.observation).toMatchObject({ observedAt: null, freshness: 'unknown', quality: 'partial' });
    expect(result.issues).toContain('Quote observation time is unknown; live freshness cannot be verified.');
  });

  it('marks old quotes stale and delayed quotes as delayed', () => {
    expect(normalizeMarketQuoteObservation({
      ...base, observedAt: now - 10 * 60_000
    }, { now }).observation?.freshness).toBe('stale');
    expect(normalizeMarketQuoteObservation({
      ...base, delayClass: 'DELAYED'
    }, { now }).observation?.freshness).toBe('delayed');
    expect(normalizeMarketQuoteObservation({
      ...base, observedAt: now - 10 * 60_000, delayClass: 'unknown'
    }, { now }).observation?.freshness).toBe('stale');
  });

  it('rejects impossible future observations and invalid prices/receipt times', () => {
    expect(normalizeMarketQuoteObservation({
      ...base, observedAt: now + 5 * 60_000
    }, { now }).observation).toMatchObject({ observedAt: null, freshness: 'unknown' });
    expect(normalizeMarketQuoteObservation({ ...base, price: 0 }, { now }).observation).toBeNull();
    expect(normalizeMarketQuoteObservation({ ...base, receivedAt: null }, { now }).observation).toBeNull();
    const futureReceipt = normalizeMarketQuoteObservation({
      ...base, receivedAt: now + 5 * 60_000
    }, { now });
    expect(futureReceipt.observation).toBeNull();
    expect(futureReceipt.issues).toContain('Quote receipt timestamp is in the future; observation was rejected.');
  });
});

describe('normalizeMarketHistoryPoints', () => {
  it('withholds conflicting duplicate candles instead of selecting a response-order winner', () => {
    const result = normalizeMarketHistoryPoints([
      { timestamp: '2026-11-06T12:02:00.000Z', close: '102', volume: '4' },
      { timestamp: 1793966400, close: 101 },
      { timestamp: '2026-11-06T12:02:00.000Z', close: 103 }
    ]);
    expect(result.points).toEqual([{ timestamp: 1793966400000, price: 101 }]);
    expect(result.observedAt).toBe(1793966400000);
    expect(result.quality).toBe('partial');
    expect(result.issues[0]).toContain('Conflicting historical observations share timestamp');
  });

  it('returns partial quality for malformed rows and bounds the output', () => {
    const result = normalizeMarketHistoryPoints([
      null,
      { time: 'invalid', close: 10 },
      { time: 1793966400, close: 100 },
      { time: 1793966460, close: 101 }
    ], { maxPoints: 1 });
    expect(result.points).toEqual([{ timestamp: 1793966460000, price: 101 }]);
    expect(result.quality).toBe('partial');
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('attaches provider, instrument, currency, interval, and receipt provenance to history', () => {
    expect(normalizeMarketHistoryResponse({
      symbol: 'aapl.us',
      provider: 'yahoo',
      receivedAt: '2026-11-06T12:03:00.000Z',
      interval: '1d',
      currency: 'USD',
      assetType: 'EQUITY',
      points: [{ time: '2026-11-06T12:00:00.000Z', close: 210 }]
    })).toMatchObject({
      quality: 'complete',
      observedAt: Date.parse('2026-11-06T12:00:00.000Z'),
      freshness: 'unknown',
      session: 'UNKNOWN',
      delayClass: 'unknown',
      provider: 'YAHOO',
      receivedAt: Date.parse('2026-11-06T12:03:00.000Z'),
      interval: '1D',
      instrument: {
        id: 'EQUITY:US:AAPL',
        symbol: 'AAPL',
        quoteCurrency: 'USD'
      },
      points: [{ timestamp: Date.parse('2026-11-06T12:00:00.000Z'), price: 210 }]
    });
  });

  it('keeps historical series freshness and session explicitly unknown', () => {
    const now = Date.parse('2026-11-06T12:00:00.000Z');
    const result = normalizeMarketHistoryResponse({
      symbol: 'AAPL.US', provider: 'test', receivedAt: now,
      interval: '1d', currency: 'USD',
      points: [{ time: now - 86_400_000, close: 100 }]
    });
    expect(result).toMatchObject({
      observedAt: now - 86_400_000,
      freshness: 'unknown',
      session: 'UNKNOWN',
      delayClass: 'unknown'
    });
  });

  it('downgrades historical responses with missing source metadata', () => {
    const result = normalizeMarketHistoryResponse({
      symbol: 'AAPL',
      provider: '',
      receivedAt: null,
      interval: '',
      points: [{ time: 1793966400, close: 210 }]
    });
    expect(result.quality).toBe('partial');
    expect(result.provider).toBeUndefined();
    expect(result.receivedAt).toBeUndefined();
    expect(result.issues).toContain('Historical data provider is missing.');
  });

  it('reports an unavailable history when no usable points are present', () => {
    expect(normalizeMarketHistoryPoints([{ time: 1, close: 0 }])).toMatchObject({
      points: [], quality: 'unavailable'
    });
  });
  it('reports gaps only when a verified calendar supplies expected timestamps', () => {
    const first = Date.parse('2026-11-05T00:00:00.000Z');
    const missing = Date.parse('2026-11-06T00:00:00.000Z');
    const last = Date.parse('2026-11-07T00:00:00.000Z');
    const observed = [
      { timestamp: first, price: 10 },
      { timestamp: last, price: 12 }
    ];
    expect(findMissingMarketHistoryTimestamps([first, missing, last], observed)).toEqual([missing]);
    expect(normalizeMarketHistoryResponse({
      symbol: 'AAPL.US', provider: 'test', receivedAt: Date.now(),
      interval: '1D', currency: 'USD', expectedTimestamps: [first, missing, last],
      points: observed
    })).toMatchObject({ quality: 'partial', missingTimestamps: [missing] });
  });

  it('downgrades historical responses with a future receipt timestamp', () => {
    const result = normalizeMarketHistoryResponse({
      symbol: 'AAPL.US', provider: 'test', receivedAt: Date.now() + 5 * 60_000,
      interval: '1D', currency: 'USD',
      points: [{ timestamp: Date.now() - 60_000, price: 100 }]
    });
    expect(result.quality).toBe('partial');
    expect(result.receivedAt).toBeUndefined();
    expect(result.issues).toContain('Historical data receipt timestamp is in the future; provenance is incomplete.');
  });

});

describe('FX rate contract', () => {
  const now = Date.parse('2026-11-06T12:00:00.000Z');

  it('requires an explicit ordered currency pair and records quote units per base unit', () => {
    const result = normalizeFxRate({
      baseCurrency: 'usd',
      quoteCurrency: 'eur',
      rate: '0.92',
      provider: 'ecb',
      observedAt: now - 60_000,
      receivedAt: now
    });
    expect(result.rate).toMatchObject({
      baseCurrency: 'USD',
      quoteCurrency: 'EUR',
      direction: 'BASE_TO_QUOTE',
      rate: 0.92,
      session: null,
      quality: 'complete'
    });
    expect(isFxRateUsableForConversion(result.rate!, now)).toBe(true);
  });

  it('only returns a conversion rate for the exact ordered BASE_TO_QUOTE pair', () => {
    const rate = normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92,
      provider: 'test', observedAt: now - 60_000, receivedAt: now
    }).rate!;
    expect(getFxConversionRate(rate, 'USD', 'EUR', now)).toBe(0.92);
    expect(getFxConversionRate(rate, 'EUR', 'USD', now)).toBeNull();
    expect(getFxConversionRate(rate, 'USD', 'GBP', now)).toBeNull();
    expect(getFxConversionRate({ ...rate, quality: 'partial' }, 'USD', 'EUR', now)).toBeNull();
  });

  it('never auto-inverts a pair and rejects invalid or identical currencies', () => {
    expect(normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'USD', rate: 1, provider: 'test',
      observedAt: now, receivedAt: now
    }).rate).toBeNull();
    expect(normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0, provider: 'test',
      observedAt: now, receivedAt: now
    }).rate).toBeNull();
  });

  it('preserves a provider-specific FX session without inventing one when omitted', () => {
    const withSession = normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92,
      provider: 'test', observedAt: now, receivedAt: now, session: 'OPEN'
    }).rate;
    expect(withSession?.session).toBe('OPEN');
    const withoutSession = normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92,
      provider: 'test', observedAt: now, receivedAt: now
    }).rate;
    expect(withoutSession?.session).toBeNull();
  });

  it('keeps timestamp-less rates visible as partial but never usable for conversion', () => {
    const result = normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92,
      provider: 'test', receivedAt: now
    });
    expect(result.rate).toMatchObject({ quality: 'partial', observedAt: null });
    expect(isFxRateUsableForConversion(result.rate!, now)).toBe(false);
  });

  it('does not apply stale or future FX observations', () => {
    const stale = normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92,
      provider: 'test', observedAt: now - 3 * 24 * 60 * 60_000, receivedAt: now
    }).rate!;
    expect(isFxRateUsableForConversion(stale, now)).toBe(false);
    expect(isFxRateUsableForConversion({
      ...stale, quality: 'complete', observedAt: now + 60_000
    }, now)).toBe(false);
    expect(isFxRateUsableForConversion({
      ...stale, quoteCurrency: 'USD', baseCurrency: 'USD'
    } as never, now)).toBe(false);
    expect(isFxRateUsableForConversion({
      ...stale, rate: Number.NaN
    }, now)).toBe(false);
  });
  it('rejects future FX receipts even when the observation timestamp is plausible', () => {
    expect(normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92,
      provider: 'test', observedAt: now - 30_000, receivedAt: now + 5 * 60_000
    }, { now }).rate).toBeNull();
  });

  it('falls back only to providers that return the exact requested pair and valid provenance', async () => {
    const inverse = normalizeFxRate({
      baseCurrency: 'EUR', quoteCurrency: 'USD', rate: 1.08,
      provider: 'INVERSE', observedAt: now - 10_000, receivedAt: now
    }).rate!;
    const exact = normalizeFxRate({
      baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92,
      provider: 'EXACT', observedAt: now - 10_000, receivedAt: now
    }).rate!;
    const registry = createFxRateProviderRegistry([
      { providerId: 'INVERSE', fetchRate: vi.fn().mockResolvedValue({ rate: inverse, issues: [] }) },
      { providerId: 'EXACT', fetchRate: vi.fn().mockResolvedValue({ rate: exact, issues: [] }) }
    ], { now: () => now });
    const result = await registry.fetchExactPair('USD', 'EUR');
    expect(result).toMatchObject({
      provider: 'EXACT',
      rate: { baseCurrency: 'USD', quoteCurrency: 'EUR', rate: 0.92 }
    });
    expect(result.issues).toContain('INVERSE returned a different or reversed FX pair; the rate was ignored.');
  });

  it('rejects duplicate providers and aborts a provider chain on cancellation', async () => {
    const adapter = { providerId: 'TEST', fetchRate: vi.fn().mockResolvedValue({ rate: null, issues: [] }) };
    expect(() => createFxRateProviderRegistry([adapter, adapter])).toThrow('unique');
    const controller = new AbortController();
    controller.abort();
    await expect(createFxRateProviderRegistry([adapter]).fetchExactPair('USD', 'EUR', controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

});

describe('out-of-order market observations', () => {
  const now = Date.parse('2026-11-06T12:00:00.000Z');
  const create = (observedAt: number, requestSequence: number) =>
    normalizeMarketQuoteObservation({
      symbol: 'AAPL', price: 100 + requestSequence, provider: 'test',
      observedAt, receivedAt: now, currency: 'USD', delayClass: 'LIVE', requestSequence
    }).observation!;

  it('rejects an older observation even when it arrives later', () => {
    expect(shouldAcceptMarketObservation(create(now - 30_000, 2), create(now - 60_000, 3))).toBe(false);
  });

  it('prefers a newer source observation and uses request sequence only as a tie-breaker', () => {
    expect(shouldAcceptMarketObservation(create(now - 60_000, 2), create(now - 30_000, 1))).toBe(true);
    expect(shouldAcceptMarketObservation(create(now - 30_000, 2), create(now - 30_000, 3))).toBe(true);
    expect(shouldAcceptMarketObservation(create(now - 30_000, 3), create(now - 30_000, 2))).toBe(false);
  });

  it('does not let an unknown-timestamp response overwrite a known observation', () => {
    const current = create(now - 30_000, 2);
    const candidate = normalizeMarketQuoteObservation({
      symbol: 'AAPL', price: 101, provider: 'test',
      receivedAt: now, currency: 'USD', delayClass: 'unknown', requestSequence: 3
    }).observation!;
    expect(shouldAcceptMarketObservation(current, candidate)).toBe(false);
  });
  it('resolves effective-dated ticker aliases only when a historical date is supplied', () => {
    const before = normalizeInstrumentIdentity({
      symbol: 'FB', exchange: 'NASDAQ', assetType: 'EQUITY', quoteCurrency: 'USD', asOf: '2022-06-08'
    });
    const after = normalizeInstrumentIdentity({
      symbol: 'META', exchange: 'NASDAQ', assetType: 'EQUITY', quoteCurrency: 'USD', asOf: '2022-06-09'
    });
    const withoutDate = normalizeInstrumentIdentity({
      symbol: 'FB', exchange: 'NASDAQ', assetType: 'EQUITY', quoteCurrency: 'USD'
    });

    expect(before.instrument).toMatchObject({
      id: 'CUSIP:30303M102', symbol: 'FB', aliases: ['META']
    });
    expect(after.instrument).toMatchObject({
      id: 'CUSIP:30303M102', symbol: 'META', aliases: ['FB']
    });
    expect(withoutDate.instrument).toMatchObject({
      id: 'EQUITY:NASDAQ:FB', symbol: 'FB'
    });
  });

});


describe('effective-dated instrument identity through market-data ingestion', () => {
  it('resolves quote aliases using the provider observation date, not receipt time', () => {
    const receivedAt = Date.parse('2022-06-10T12:00:00.000Z');
    const beforeChange = normalizeMarketQuoteObservation({
      symbol: 'FB',
      exchange: 'NASDAQ',
      assetType: 'EQUITY',
      currency: 'USD',
      price: 190,
      provider: 'test',
      observedAt: '2022-06-08T20:00:00.000Z',
      receivedAt,
      delayClass: 'LIVE'
    }, { now: receivedAt });
    const afterChange = normalizeMarketQuoteObservation({
      symbol: 'META',
      exchange: 'NASDAQ',
      assetType: 'EQUITY',
      currency: 'USD',
      price: 190,
      provider: 'test',
      observedAt: '2022-06-09T20:00:00.000Z',
      receivedAt,
      delayClass: 'LIVE'
    }, { now: receivedAt });

    expect(beforeChange.observation?.instrument).toMatchObject({
      id: 'CUSIP:30303M102',
      symbol: 'FB',
      aliases: ['META']
    });
    expect(afterChange.observation?.instrument).toMatchObject({
      id: 'CUSIP:30303M102',
      symbol: 'META',
      aliases: ['FB']
    });
  });

  it('uses the exchange-local effective date when a quote timestamp crosses UTC midnight', () => {
    const receivedAt = Date.parse('2022-06-09T00:10:00.000Z');
    const result = normalizeMarketQuoteObservation({
      symbol: 'FB',
      exchange: 'NASDAQ',
      assetType: 'EQUITY',
      currency: 'USD',
      price: 190,
      provider: 'test',
      observedAt: '2022-06-09T00:00:00.000Z',
      receivedAt,
      delayClass: 'LIVE'
    }, { now: receivedAt });

    // 00:00 UTC on June 9 was still June 8 in New York, before the ticker change.
    expect(result.observation?.instrument).toMatchObject({
      id: 'CUSIP:30303M102',
      symbol: 'FB',
      aliases: ['META']
    });
  });

  it('does not infer an alias date from receipt time when quote observation time is missing', () => {
    const receivedAt = Date.parse('2026-12-02T10:00:00.000Z');
    const result = normalizeMarketQuoteObservation({
      symbol: 'FB',
      exchange: 'NASDAQ',
      assetType: 'EQUITY',
      currency: 'USD',
      price: 190,
      provider: 'test',
      receivedAt,
      delayClass: 'unknown'
    }, { now: receivedAt });

    expect(result.observation?.instrument).toMatchObject({
      id: 'EQUITY:NASDAQ:FB',
      symbol: 'FB',
      aliases: []
    });
    expect(result.observation?.freshness).toBe('unknown');
  });

  it('resolves one stable instrument identity for a historical series spanning a ticker change', () => {
    const receivedAt = Date.parse('2026-12-02T10:00:00.000Z');
    const result = normalizeMarketHistoryResponse({
      symbol: 'META',
      exchange: 'NASDAQ',
      assetType: 'EQUITY',
      currency: 'USD',
      provider: 'test',
      receivedAt,
      interval: '1D',
      points: [
        { timestamp: '2022-06-08T20:00:00.000Z', close: 189 },
        { timestamp: '2022-06-09T20:00:00.000Z', close: 190 }
      ]
    });

    expect(result.instrument).toMatchObject({
      id: 'CUSIP:30303M102',
      symbol: 'META',
      aliases: ['FB']
    });
    expect(result.points).toEqual([
      { timestamp: Date.parse('2022-06-08T20:00:00.000Z'), price: 189 },
      { timestamp: Date.parse('2022-06-09T20:00:00.000Z'), price: 190 }
    ]);
  });

  it('resolves the symbol active during a historical-only range when the provider is queried by a newer alias', () => {
    const receivedAt = Date.parse('2026-12-02T10:00:00.000Z');
    const result = normalizeMarketHistoryResponse({
      symbol: 'META',
      exchange: 'NASDAQ',
      assetType: 'EQUITY',
      currency: 'USD',
      provider: 'test',
      receivedAt,
      interval: '1D',
      points: [{ timestamp: '2022-06-08T20:00:00.000Z', close: 189 }]
    });

    expect(result.instrument).toMatchObject({
      id: 'CUSIP:30303M102',
      symbol: 'FB',
      aliases: ['META']
    });
    expect(result.points).toHaveLength(1);
  });

  it('does not resolve a history alias when there is no valid source observation date', () => {
    const receivedAt = Date.parse('2026-12-02T10:00:00.000Z');
    const result = normalizeMarketHistoryResponse({
      symbol: 'META',
      exchange: 'NASDAQ',
      assetType: 'EQUITY',
      currency: 'USD',
      provider: 'test',
      receivedAt,
      interval: '1D',
      points: [{ timestamp: 'invalid', close: 189 }]
    });

    expect(result.instrument).toMatchObject({
      id: 'EQUITY:NASDAQ:META',
      symbol: 'META',
      aliases: []
    });
    expect(result.quality).toBe('unavailable');
  });
});
