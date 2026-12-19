import { describe, expect, it, vi } from "vitest";
import { fetchFreedomTradeNetQuoteStreamOnce, proxyFetch } from "./api";
import { fetchFreedomHistory, fetchFreedomQuote, fetchFreedomQuoteWebSocket, normalizeFreedomQuote } from "./freedomMarketData";

vi.mock("./api", () => ({
  proxyFetch: vi.fn(),
  fetchFreedomTradeNetQuoteStreamOnce: vi.fn()
}));

describe('fetchFreedomHistory', () => {
  it('normalizes the existing TradeNet daily HLOC response with source and instrument provenance', async () => {
    vi.mocked(proxyFetch).mockResolvedValue({
      ok: true,
      provider: 'Freedom TradeNet',
      symbol: 'AAPL.US',
      data: {
        hloc: [
          { t: 1793966400, o: 98, h: 103, l: 97, c: 101, v: 1200 },
          { t: 1793880000, o: 96, h: 100, l: 95, c: 99, v: 900 }
        ]
      }
    });

    await expect(fetchFreedomHistory('AAPL')).resolves.toMatchObject({
      quality: 'partial',
      provider: 'FREEDOM TRADENET',
      interval: '1D',
      instrument: {
        id: 'UNKNOWN:US:AAPL',
        symbol: 'AAPL',
        exchange: 'US',
        quoteCurrency: null
      },
      points: [
        { timestamp: 1793880000000, price: 99, open: 96, high: 100, low: 95, volume: 900 },
        { timestamp: 1793966400000, price: 101, open: 98, high: 103, low: 97, volume: 1200 }
      ]
    });
    expect(proxyFetch).toHaveBeenCalledWith('freedom-history', { symbol: 'AAPL.US' }, {});
  });


  it('forwards the requested daily candle window to the Worker', async () => {
    const startAt = Date.parse('2026-11-01T00:00:00.000Z');
    const endAt = Date.parse('2026-11-07T23:59:00.000Z');
    vi.mocked(proxyFetch).mockResolvedValue({
      ok: true,
      provider: 'Freedom TradeNet',
      symbol: 'GOOGL.US',
      data: [{ t: 1793966400, c: 284.64 }]
    });

    await expect(fetchFreedomHistory('GOOGL', { startAt, endAt }))
      .resolves.toMatchObject({ points: [{ price: 284.64 }] });
    expect(proxyFetch).toHaveBeenCalledWith(
      'freedom-history',
      { symbol: 'GOOGL.US', startAt, endAt },
      {}
    );
  });

  it('uses only explicitly supplied instrument metadata and supports a forced uncached history request', async () => {
    vi.mocked(proxyFetch).mockResolvedValue({
      ok: true, provider: 'Freedom TradeNet', symbol: 'AAPL.US',
      data: [{ t: 1793966400, c: 101 }]
    });

    await expect(fetchFreedomHistory('AAPL', {
      force: true, currency: 'USD', assetType: 'EQUITY'
    })).resolves.toMatchObject({
      quality: 'complete',
      instrument: { id: 'EQUITY:US:AAPL', quoteCurrency: 'USD', assetType: 'EQUITY' }
    });
    expect(proxyFetch).toHaveBeenCalledWith(
      'freedom-history', { symbol: 'AAPL.US' }, { cache: 'no-store' }
    );
  });

  it('passes caller cancellation through to the read-only history request', async () => {
    const controller = new AbortController();
    vi.mocked(proxyFetch).mockResolvedValue({
      ok: true, provider: 'Freedom TradeNet', symbol: 'AAPL.US',
      data: [{ t: 1793966400, c: 101 }]
    });

    await fetchFreedomHistory('AAPL', { signal: controller.signal });
    expect(proxyFetch).toHaveBeenCalledWith(
      'freedom-history',
      { symbol: 'AAPL.US' },
      { signal: controller.signal }
    );
  });

  it('retries a transient Freedom history transport failure and preserves cancellation', async () => {
    const controller = new AbortController();
    vi.mocked(proxyFetch)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        ok: true, provider: 'Freedom TradeNet', symbol: 'AAPL.US',
        data: [{ t: 1793966400, c: 101 }]
      });

    await expect(fetchFreedomHistory('AAPL', { signal: controller.signal }))
      .resolves.toMatchObject({ points: [{ price: 101 }] });
    expect(proxyFetch).toHaveBeenCalledTimes(2);
    expect(proxyFetch).toHaveBeenNthCalledWith(
      1, 'freedom-history', { symbol: 'AAPL.US' }, { signal: controller.signal }
    );
    expect(proxyFetch).toHaveBeenNthCalledWith(
      2, 'freedom-history', { symbol: 'AAPL.US' }, { signal: controller.signal }
    );
  });

  it('rejects mismatched provider symbols and malformed action envelopes', async () => {
    vi.mocked(proxyFetch).mockResolvedValueOnce({
      ok: true, provider: 'Freedom TradeNet', symbol: 'MSFT.US', data: []
    });
    await expect(fetchFreedomHistory('AAPL')).rejects.toThrow('different ticker');

    vi.mocked(proxyFetch).mockResolvedValueOnce({ ok: false, error: 'provider unavailable' });
    await expect(fetchFreedomHistory('AAPL')).rejects.toThrow('provider unavailable');
  });
});

describe("normalizeFreedomQuote", () => {
  it("normalizes a quote payload with common Tradernet field names", () => {
    const quote = normalizeFreedomQuote({
      quotes: [{ ticker: "AAPL.US", last: "210.5", prevClose: "205", change: "5.5", changePercent: "2.68", time: 1760000000 }]
    }, "AAPL");
    expect(quote).toMatchObject({
      symbol: "AAPL",
      price: 210.5,
      previousClose: 205,
      sourceTimestamp: 1760000000000
    });
    expect(quote?.change).toBeCloseTo(5.5, 10);
    expect(quote?.changePercent).toBeCloseTo(2.68, 10);
  });

  it("normalizes the documented TradeNet stock-quote response fields", () => {
    const quote = normalizeFreedomQuote({
      quotes: [{
        c: "GOOGL.US",
        ltp: "279.84",
        pp: "274.00",
        chg: "5.84",
        pcp: "2.1314",
        ltt: 1793450000
      }]
    }, "GOOGL");
    expect(quote).toMatchObject({
      symbol: "GOOGL",
      price: 279.84,
      previousClose: 274,
      sourceTimestamp: 1793450000000
    });
    expect(quote?.change).toBeCloseTo(5.84, 10);
    expect(quote?.changePercent).toBeCloseTo(2.1314, 10);
  });

  it("keeps TradeNet share volume separate from daily traded value and explicit currency", () => {
    expect(normalizeFreedomQuote({
      q: [{ c: "GOOGL.US", ltp: 280.5, vol: 123456, vlt: 987654321.25, x_curr: "USD" }]
    }, "GOOGL")).toMatchObject({
      volume: 123456,
      volumeValue: 987654321.25,
      currency: "USD"
    });
  });

  it("does not treat monetary vlt as unit-count volume when vol is absent", () => {
    expect(normalizeFreedomQuote({
      q: [{ c: "GOOGL.US", ltp: 280.5, vlt: 9100000000, x_curr: "USD" }]
    }, "GOOGL")).toMatchObject({
      volume: null,
      volumeValue: 9100000000,
      currency: "USD"
    });
  });

  it("does not infer quote currency when the provider omits it", () => {
    const quote = normalizeFreedomQuote({
      q: [{ c: "GOOGL.US", ltp: 280.5, vol: 123456, vlt: 987654321.25 }]
    }, "GOOGL");
    expect(quote?.currency).toBeNull();
    expect(quote).toMatchObject({ volume: 123456, volumeValue: 987654321.25 });
  });

  it("normalizes the documented TradeNet q-array response envelope", () => {
    const quote = normalizeFreedomQuote({
      q: [{
        c: "GOOGL.US",
        ltp: "279.84",
        pp: "274.00",
        chg: "5.84",
        pcp: "2.1314",
        ltt: "2026-10-31T16:54:00"
      }]
    }, "GOOGL");
    expect(quote).toMatchObject({
      symbol: "GOOGL",
      price: 279.84,
      previousClose: 274
    });
    expect(quote?.change).toBeCloseTo(5.84, 10);
    expect(quote?.changePercent).toBeCloseTo(2.1314, 10);
  });

  it("normalizes a q-array nested inside the API response data envelope", () => {
    const quote = normalizeFreedomQuote({
      data: {
        q: [{ c: "GOOGL.US", ltp: 279.84, pp: 274, chg: 5.84, pcp: 2.1314 }]
      }
    }, "GOOGL");
    expect(quote).toMatchObject({
      price: 279.84,
      previousClose: 274
    });
    expect(quote?.change).toBeCloseTo(5.84, 10);
    expect(quote?.changePercent).toBeCloseTo(2.1314, 10);
  });

  it("does not invent daily movement when the provider omits it", () => {
    expect(normalizeFreedomQuote({ lastPrice: 110, previous_close: 100 }, "XYZ")).toMatchObject({
      price: 110,
      previousClose: 100,
      change: null,
      changePercent: null
    });
  });

  it("uses provider daily movement without recalculating it from previous close", () => {
    const quote = normalizeFreedomQuote({
      q: [{ c: "GOOGL.US", ltp: 288.26, pp: 291.70, chg: -3.20, pcp: -1.10 }]
    }, "GOOGL");

    expect(quote).toMatchObject({
      price: 288.26, previousClose: 291.70, change: -3.20, changePercent: -1.10
    });
  });

  it("uses provider daily fields whether or not previous close is available", () => {
    expect(normalizeFreedomQuote({
      q: [{ c: "GOOGL.US", ltp: 288.26, pp: 291.70, chg: -3.44, pcp: -1.18 }]
    }, "GOOGL")).toMatchObject({
      price: 288.26,
      previousClose: 291.70,
      change: -3.44,
      changePercent: -1.18
    });
  });

  it("bypasses the closed-session cache for a forced Freedom quote", async () => {
    vi.mocked(proxyFetch).mockResolvedValue({
      ok: true,
      provider: 'Freedom TradeNet',
      symbol: 'AAPL.US',
      data: { q: [{ c: "AAPL.US", ltp: 215, pp: 200, chg: 15, pcp: 7.5 }] }
    });

    await expect(fetchFreedomQuote("AAPL", true)).resolves.toMatchObject({ price: 215 });
    expect(proxyFetch).toHaveBeenCalledWith(
      "freedom-quote",
      { symbol: "AAPL.US" },
      { cache: "no-store" }
    );
  });


  it('retries a transient Freedom REST quote transport failure and forwards cancellation', async () => {
    const controller = new AbortController();
    vi.mocked(proxyFetch)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        ok: true,
        provider: 'Freedom TradeNet',
        symbol: 'AAPL.US',
        data: { q: [{ c: 'AAPL.US', ltp: 215, pp: 200, chg: 15, pcp: 7.5 }] }
      });

    await expect(fetchFreedomQuote('AAPL', true, controller.signal))
      .resolves.toMatchObject({ price: 215 });
    expect(proxyFetch).toHaveBeenCalledTimes(2);
    expect(proxyFetch).toHaveBeenNthCalledWith(
      1, 'freedom-quote', { symbol: 'AAPL.US' },
      { cache: 'no-store', signal: controller.signal }
    );
    expect(proxyFetch).toHaveBeenNthCalledWith(
      2, 'freedom-quote', { symbol: 'AAPL.US' },
      { cache: 'no-store', signal: controller.signal }
    );
  });

  it("uses the authenticated q WebSocket payload for the requested ticker", async () => {
    vi.mocked(fetchFreedomTradeNetQuoteStreamOnce).mockResolvedValue({
      ok: true,
      source: "authenticated_websocket",
      symbol: "AAPL.US",
      data: { q: [{ c: "AAPL.US", ltp: 215, pp: 200, chg: 15, pcp: 7.5, bbp: 214.9, bap: 215.1, vol: 1234, ltt: "2026-11-03T15:30:00", UTCOffset: -300, acc_srv_tm: "2026-11-03 15:30:01.000" }] }
    });

    await expect(fetchFreedomQuoteWebSocket("AAPL")).resolves.toMatchObject({
      symbol: "AAPL",
      price: 215,
      previousClose: 200,
      change: 15,
      changePercent: 7.5,
      bid: 214.9,
      ask: 215.1,
      volume: 1234,
      lastTradeTime: "2026-11-03T15:30:00",
      utcOffset: -300,
      serverTime: "2026-11-03 15:30:01.000"
    });
    expect(fetchFreedomTradeNetQuoteStreamOnce).toHaveBeenCalledWith("AAPL.US", {});
  });
  it('rejects a caller-aborted one-shot quote before starting the shared transport request', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(fetchFreedomQuoteWebSocket('AAPL', controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFreedomTradeNetQuoteStreamOnce).not.toHaveBeenCalled();
  });

  it('forwards caller cancellation to the shared quote transport without translating it to timeout', async () => {
    const controller = new AbortController();
    vi.mocked(fetchFreedomTradeNetQuoteStreamOnce).mockImplementationOnce((_symbol, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      })
    );

    const pending = fetchFreedomQuoteWebSocket('AAPL', controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFreedomTradeNetQuoteStreamOnce).toHaveBeenCalledWith('AAPL.US', {
      signal: controller.signal
    });
  });

  it('rejects malformed and mismatched Freedom REST quote envelopes', async () => {
    vi.mocked(proxyFetch).mockResolvedValueOnce({
      ok: true, provider: 'Freedom TradeNet', symbol: 'MSFT.US',
      data: { q: [{ c: 'MSFT.US', ltp: 215 }] }
    });
    await expect(fetchFreedomQuote('AAPL')).rejects.toThrow('different ticker');

    vi.mocked(proxyFetch).mockResolvedValueOnce({
      ok: false, error: 'Freedom quote unavailable'
    });
    await expect(fetchFreedomQuote('AAPL')).rejects.toThrow('Freedom quote unavailable');
  });


  it("rejects unconfirmed, mismatched, and invalid WebSocket quote payloads", async () => {
    vi.mocked(fetchFreedomTradeNetQuoteStreamOnce).mockResolvedValueOnce({
      ok: false, error: "TradeNet quote event was not confirmed."
    });
    await expect(fetchFreedomQuoteWebSocket("AAPL")).rejects.toThrow("TradeNet quote event was not confirmed.");

    vi.mocked(fetchFreedomTradeNetQuoteStreamOnce).mockResolvedValueOnce({
      ok: true, source: "authenticated_websocket", symbol: "AAPL.US",
      data: { q: [{ c: "MSFT.US", ltp: 215 }] }
    });
    await expect(fetchFreedomQuoteWebSocket("AAPL")).rejects.toThrow("different ticker");

    vi.mocked(fetchFreedomTradeNetQuoteStreamOnce).mockResolvedValueOnce({
      ok: true, source: "authenticated_websocket", symbol: "AAPL.US",
      data: { q: [{ c: "AAPL.US", ltp: 0 }] }
    });
    await expect(fetchFreedomQuoteWebSocket("AAPL")).rejects.toThrow("unsupported quote payload");
  });

  it("normalizes a close market state without guessing a source timestamp from ISO local time", () => {
    const quote = normalizeFreedomQuote({
      q: [{
        c: "GOOGL.US", ltp: 280.55, pp: 279.84, chg: 0.72, pcp: 0.26,
        ltt: "2026-11-02T19:19:38", UTCOffset: -300,
        marketStatus: "CLOSE", acc_srv_tm: "2026-11-03 10:30:50.880"
      }]
    }, "GOOGL");

    expect(quote).toMatchObject({
      price: 280.55,
      marketState: "CLOSED",
      sourceTimestamp: null,
      lastTradeTime: "2026-11-02T19:19:38",
      utcOffset: -300,
      serverTime: "2026-11-03 10:30:50.880"
    });
  });

  it("rejects empty, malformed, and non-positive prices", () => {
    expect(normalizeFreedomQuote(null, "AAPL")).toBeNull();
    expect(normalizeFreedomQuote({ last: "not-a-number" }, "AAPL")).toBeNull();
    expect(normalizeFreedomQuote({ last: 0 }, "AAPL")).toBeNull();
  });
});
