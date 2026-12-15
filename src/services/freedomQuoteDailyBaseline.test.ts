import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFreedomHistory } from './freedomMarketData';
import { resolveFreedomQuoteDailyBaseline, resetFreedomQuoteDailyBaselineCache } from './freedomQuoteDailyBaseline';

vi.mock('./freedomMarketData', () => ({ fetchFreedomHistory: vi.fn() }));

const quote = {
  symbol: 'GOOGL', price: 268.38, previousClose: 285.17,
  change: -16.79, changePercent: -5.887,
  sourceTimestamp: null, currency: 'USD', raw: {}
};

describe('resolveFreedomQuoteDailyBaseline', () => {
  beforeEach(() => {
    resetFreedomQuoteDailyBaselineCache();
    vi.mocked(fetchFreedomHistory).mockReset();
  });

  it('uses the latest completed New York daily candle, not a stale provider previous close', async () => {
    vi.mocked(fetchFreedomHistory).mockResolvedValue({
      quality: 'complete',
      points: [
        { timestamp: Date.parse('2026-12-04T12:00:00Z'), price: 285.17 },
        { timestamp: Date.parse('2026-12-11T12:00:00Z'), price: 268.85 },
        { timestamp: Date.parse('2026-12-14T12:00:00Z'), price: 266.59 }
      ],
      observedAt: Date.parse('2026-12-14T12:00:00Z'),
      freshness: 'delayed', session: 'CLOSED', delayClass: 'delayed', issues: []
    } as never);

    const resolved = await resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-15T05:37:00Z'));

    expect(fetchFreedomHistory).toHaveBeenCalledWith('GOOGL', expect.objectContaining({ currency: 'USD', force: true }));
    expect(resolved.previousClose).toBe(266.59);
    expect(resolved.change).toBeCloseTo(1.79, 8);
    expect(resolved.changePercent).toBeCloseTo((1.79 / 266.59) * 100, 8);
  });

  it('fails closed when historical candles cannot verify a previous close', async () => {
    vi.mocked(fetchFreedomHistory).mockRejectedValue(new Error('history unavailable'));

    const resolved = await resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-15T05:37:00Z'));

    expect(resolved.price).toBe(268.38);
    expect(resolved.previousClose).toBeNull();
    expect(resolved.change).toBeNull();
    expect(resolved.changePercent).toBeNull();
  });

  it('shares one historical lookup for repeated quotes in the same ticker and trading date', async () => {
    vi.mocked(fetchFreedomHistory).mockResolvedValue({
      quality: 'complete',
      points: [{ timestamp: Date.parse('2026-12-14T12:00:00Z'), price: 266.59 }],
      observedAt: Date.parse('2026-12-14T12:00:00Z'),
      freshness: 'delayed', session: 'CLOSED', delayClass: 'delayed', issues: []
    } as never);

    await Promise.all([
      resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-15T05:37:00Z')),
      resolveFreedomQuoteDailyBaseline({ ...quote, price: 269 }, Date.parse('2026-12-15T05:38:00Z'))
    ]);

    expect(fetchFreedomHistory).toHaveBeenCalledTimes(1);
  });
  it('rejects partial history even when it contains a plausible prior-day candle', async () => {
    vi.mocked(fetchFreedomHistory).mockResolvedValue({
      quality: 'partial',
      points: [{ timestamp: Date.parse('2026-12-14T12:00:00Z'), price: 266.59 }],
      observedAt: Date.parse('2026-12-14T12:00:00Z'),
      freshness: 'delayed', session: 'CLOSED', delayClass: 'delayed',
      issues: ['Historical series is incomplete.']
    } as never);

    const resolved = await resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-15T05:37:00Z'));

    expect(resolved.previousClose).toBeNull();
    expect(resolved.change).toBeNull();
    expect(resolved.changePercent).toBeNull();
    expect(resolved.price).toBe(268.38);
  });

  it('does not share a cached baseline across different quote currencies', async () => {
    vi.mocked(fetchFreedomHistory).mockResolvedValue({
      quality: 'complete',
      points: [{ timestamp: Date.parse('2026-12-14T12:00:00Z'), price: 266.59 }],
      observedAt: Date.parse('2026-12-14T12:00:00Z'),
      freshness: 'delayed', session: 'CLOSED', delayClass: 'delayed', issues: []
    } as never);

    await Promise.all([
      resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-15T05:37:00Z')),
      resolveFreedomQuoteDailyBaseline({ ...quote, currency: 'EUR' }, Date.parse('2026-12-15T05:38:00Z'))
    ]);

    expect(fetchFreedomHistory).toHaveBeenCalledTimes(2);
    expect(fetchFreedomHistory).toHaveBeenNthCalledWith(1, 'GOOGL', expect.objectContaining({ currency: 'USD' }));
    expect(fetchFreedomHistory).toHaveBeenNthCalledWith(2, 'GOOGL', expect.objectContaining({ currency: 'EUR' }));
  });

  it('does not fall back to an older candle when the immediately preceding trading day is missing', async () => {
    vi.mocked(fetchFreedomHistory).mockResolvedValue({
      quality: 'complete',
      points: [
        { timestamp: Date.parse('2026-12-11T12:00:00Z'), price: 268.85 },
        { timestamp: Date.parse('2026-12-10T12:00:00Z'), price: 267.25 }
      ],
      observedAt: Date.parse('2026-12-11T12:00:00Z'),
      freshness: 'delayed', session: 'CLOSED', delayClass: 'delayed', issues: []
    } as never);

    const resolved = await resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-15T05:37:00Z'));

    expect(resolved.previousClose).toBeNull();
    expect(resolved.change).toBeNull();
    expect(resolved.changePercent).toBeNull();
  });

  it('uses the last completed trading day during the 20:00–21:00 ET closed gap', async () => {
    vi.mocked(fetchFreedomHistory).mockResolvedValue({
      quality: 'complete',
      points: [
        { timestamp: Date.parse('2026-12-11T12:00:00Z'), price: 268.85 },
        { timestamp: Date.parse('2026-12-14T12:00:00Z'), price: 266.59 }
      ],
      observedAt: Date.parse('2026-12-14T12:00:00Z'),
      freshness: 'delayed', session: 'CLOSED', delayClass: 'delayed', issues: []
    } as never);

    const resolved = await resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-15T01:30:00Z'));

    expect(resolved.previousClose).toBe(268.85);
    expect(resolved.change).toBeCloseTo(-0.47, 8);
  });

  it('uses the most recent completed trading date across a weekend', async () => {
    vi.mocked(fetchFreedomHistory).mockResolvedValue({
      quality: 'complete',
      points: [
        { timestamp: Date.parse('2026-12-17T12:00:00Z'), price: 270.1 },
        { timestamp: Date.parse('2026-12-18T12:00:00Z'), price: 272.4 }
      ],
      observedAt: Date.parse('2026-12-18T12:00:00Z'),
      freshness: 'delayed', session: 'CLOSED', delayClass: 'delayed', issues: []
    } as never);

    const resolved = await resolveFreedomQuoteDailyBaseline(quote, Date.parse('2026-12-19T16:00:00Z'));

    expect(resolved.previousClose).toBe(270.1);
    expect(resolved.change).toBeCloseTo(-1.72, 8);
  });

});
