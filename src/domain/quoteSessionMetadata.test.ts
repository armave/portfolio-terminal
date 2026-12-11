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

    const merged = mergeLiveQuoteDetails(previous, incoming, 100, 105);

    expect(merged).toMatchObject({
      previousClose: 95,
      change: 10,
      volumeValue: 2_500_000,
      currency: 'USD',
      lastTradeTime: '2030-06-10T14:00:00.000Z'
    });
    expect(merged?.changePercent).toBeCloseTo((10 / 95) * 100);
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
      receivedAt: Date.parse('2030-06-11T09:30:00-04:00'),
      currency: 'USD'
    };

    const merged = mergeLiveQuoteDetails(previous, incoming, 100, 101);

    expect(merged).not.toHaveProperty('change');
    expect(merged).not.toHaveProperty('changePercent');
    expect(merged).not.toHaveProperty('previousClose');
    expect(merged).not.toHaveProperty('volumeValue');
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
      previousClose: 102
    };

    expect(mergeLiveQuoteDetails(previous, incoming, 100, 103)).toMatchObject({
      previousClose: 102,
      change: 1
    });
  });

  it('does not infer a daily baseline without matching session identity', () => {
    const previous = { price: 100, previousClose: 95, change: 5 };
    const incoming = { currency: 'USD' };

    const merged = mergeLiveQuoteDetails(previous, incoming, 100, 105);

    expect(merged).not.toHaveProperty('change');
    expect(merged).not.toHaveProperty('previousClose');
  });
});
