import { describe, expect, it } from 'vitest';
import { mergeLiveQuoteDetails } from './quoteSessionMetadata';

describe('quote session metadata merging', () => {
  it('preserves partial-tick daily move and turnover within the same session', () => {
    const previous = {
      price: 100,
      previousClose: 95,
      change: 5,
      changePercent: (5 / 95) * 100,
      volumeValue: 2_500_000,
      currency: 'USD',
      lastTradeTime: '2030-06-10T14:00:00.000Z',
      serverTime: '2030-06-10T14:00:00.000Z',
      receivedAt: Date.parse('2030-06-10T10:00:00-04:00'),
      sourceTimestamp: Date.parse('2030-06-10T09:59:59-04:00')
    };
    const incoming = {
      serverTime: '2030-06-10T14:01:00.000Z',
      receivedAt: Date.parse('2030-06-10T10:01:00-04:00'),
      sourceTimestamp: Date.parse('2030-06-10T10:00:59-04:00'),
      currency: 'USD'
    };

    const merged = mergeLiveQuoteDetails(previous, incoming);

    expect(merged).toMatchObject({
      previousClose: 95,
      change: 5,
      volumeValue: 2_500_000,
      currency: 'USD',
      lastTradeTime: '2030-06-10T14:00:00.000Z'
    });
    expect(merged?.changePercent).toBeCloseTo((5 / 95) * 100);
    expect(merged?.receivedAt).toBe(incoming.receivedAt);
    expect(merged?.sourceTimestamp).toBe(incoming.sourceTimestamp);
  });

  it('does not carry inferred daily move or turnover across a provider market-date rollover', () => {
    const previous = {
      price: 100,
      previousClose: 95,
      change: 5,
      volumeValue: 2_500_000,
      currency: 'USD',
      serverTime: '2030-06-10T14:00:00.000Z',
      receivedAt: Date.parse('2030-06-10T10:00:00-04:00')
    };
    const incoming = {
      serverTime: '2030-06-11T13:30:00.000Z',
      receivedAt: Date.parse('2030-06-11T09:30:00-04:00')
    };

    const merged = mergeLiveQuoteDetails(previous, incoming);

    expect(merged).not.toHaveProperty('change');
    expect(merged).not.toHaveProperty('changePercent');
    expect(merged).not.toHaveProperty('previousClose');
    expect(merged).not.toHaveProperty('volumeValue');
    expect(merged).toMatchObject({ currency: 'USD' });
  });

  it('keeps daily movement, turnover and currency across midnight within one overnight trading date', () => {
    const previous = {
      price: 100,
      previousClose: 98,
      change: 2,
      changePercent: (2 / 98) * 100,
      volumeValue: 2_500_000,
      currency: 'USD',
      lastTradeTime: '2026-12-13T23:54:00-05:00',
      serverTime: '2026-12-13T23:55:00-05:00',
      receivedAt: Date.parse('2026-12-13T23:55:00-05:00'),
      sourceTimestamp: Date.parse('2026-12-13T23:54:00-05:00')
    };
    const incoming = {
      serverTime: '2026-12-14T00:05:00-05:00',
      receivedAt: Date.parse('2026-12-14T00:05:00-05:00'),
      // A delayed provider timestamp belongs to the prior calendar date. The
      // receipt-time trading date remains authoritative for partitioning.
      sourceTimestamp: Date.parse('2026-12-13T23:59:00-05:00')
    };

    const merged = mergeLiveQuoteDetails(previous, incoming);

    expect(merged).toMatchObject({
      previousClose: 98,
      change: 2,
      volumeValue: 2_500_000,
      currency: 'USD',
      lastTradeTime: '2026-12-13T23:54:00-05:00'
    });
    expect(merged?.changePercent).toBeCloseTo((2 / 98) * 100);
  });

  it('clears daily turnover at the 21:00 trading-date boundary but retains quote currency', () => {
    const previous = {
      price: 100,
      previousClose: 98,
      change: 2,
      changePercent: (2 / 98) * 100,
      volumeValue: 2_500_000,
      currency: 'USD',
      serverTime: '2026-12-13T20:59:00-05:00',
      receivedAt: Date.parse('2026-12-13T20:59:00-05:00')
    };
    const incoming = {
      serverTime: '2026-12-13T21:01:00-05:00',
      receivedAt: Date.parse('2026-12-13T21:01:00-05:00')
    };

    const merged = mergeLiveQuoteDetails(previous, incoming);

    expect(merged).toMatchObject({ currency: 'USD' });
    expect(merged).not.toHaveProperty('volumeValue');
    expect(merged).not.toHaveProperty('previousClose');
    expect(merged).not.toHaveProperty('change');
    expect(merged).not.toHaveProperty('changePercent');
  });

  it('does not roll an overnight quote onto a full-market holiday', () => {
    const previous = {
      price: 100,
      previousClose: 98,
      change: 2,
      volumeValue: 2_500_000,
      currency: 'USD',
      receivedAt: Date.parse('2027-01-17T20:59:00-05:00')
    };
    const incoming = {
      receivedAt: Date.parse('2027-01-17T21:01:00-05:00')
    };

    const merged = mergeLiveQuoteDetails(previous, incoming);

    expect(merged).toMatchObject({
      previousClose: 98,
      change: 2,
      volumeValue: 2_500_000,
      currency: 'USD'
    });
  });

  it('keeps provider-reported movement without recomputing it from previous close', () => {
    const previous = {
      price: 285.17, previousClose: 285.17, change: -16.79, changePercent: -5.89,
      receivedAt: Date.parse('2026-12-15T00:30:00-05:00')
    };
    const incoming = {
      price: 268.38, previousClose: 260, change: 8.2, changePercent: 3.15,
      receivedAt: Date.parse('2026-12-15T00:37:00-05:00')
    };
    const merged = mergeLiveQuoteDetails(previous, incoming);
    expect(merged).toMatchObject({ previousClose: 260, change: 8.2, changePercent: 3.15 });
  });

  it('uses an explicit incoming close even when the session changes', () => {
    const previous = {
      price: 100,
      change: 5,
      previousClose: 95,
      receivedAt: Date.parse('2030-06-10T10:00:00-04:00')
    };
    const incoming = {
      receivedAt: Date.parse('2030-06-11T09:30:00-04:00'),
      previousClose: 102,
      change: 5.6,
      changePercent: 5.49
    };

    expect(mergeLiveQuoteDetails(previous, incoming)).toMatchObject({
      previousClose: 102,
      change: 5.6,
      changePercent: 5.49
    });
  });

  it('does not carry turnover or infer a daily baseline without matching session identity', () => {
    const previous = {
      price: 100,
      previousClose: 95,
      change: 5,
      volumeValue: 2_500_000,
      currency: 'USD'
    };
    const incoming = { currency: 'USD' };

    const merged = mergeLiveQuoteDetails(previous, incoming);

    expect(merged).not.toHaveProperty('change');
    expect(merged).not.toHaveProperty('previousClose');
    expect(merged).not.toHaveProperty('volumeValue');
    expect(merged).toMatchObject({ currency: 'USD' });
  });
});
