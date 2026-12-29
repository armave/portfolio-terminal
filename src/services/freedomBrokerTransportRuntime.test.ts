import { describe, expect, it, vi } from 'vitest';
import { createFreedomBrokerTransportRuntime } from './freedomBrokerTransportRuntime';
import { normalizeFreedomPortfolio } from './freedomAccountContracts';
import { TRADE_NET_QUOTE_SNAPSHOT_TIMEOUT_MS } from './tradeNetTimeouts.js';

function createRuntime(options: { token?: string; now?: () => number; resolve?: (action: string, params: unknown, init: unknown) => unknown } = {}) {
  const proxyFetch = vi.fn((action?: string, params?: unknown, init?: unknown) =>
    Promise.resolve(options.resolve?.(action || '', params, init) ?? { action, params })
  );
  const recordMetric = vi.fn();
  const runtime = createFreedomBrokerTransportRuntime({
    proxyFetch: proxyFetch as never,
    getActiveGatewaySecret: () => options.token ?? 'token-A',
    recordMetric,
    now: options.now
  });
  return { runtime, proxyFetch, recordMetric };
}

describe('Freedom broker transport runtime', () => {
  it('routes the remaining read-only broker endpoints without changing their query contracts', async () => {
    const { runtime, proxyFetch } = createRuntime({
      resolve: (action) => action === 'freedom-portfolio-snapshot'
        ? { ok: true, source: 'authenticated_websocket', data: { result: { ps: { loaded: true, acc: [], pos: [] } } } }
        : action === 'freedom-orders-stream'
          ? { ok: true, data: { orders: { order: [] } } }
          : undefined
    });
    await runtime.fetchFreedomTradeNetPositions();
    await runtime.fetchFreedomTradeNetTrades(' 2026-01-02 ');
    await runtime.fetchFreedomTradeNetActiveOrders();
    expect(proxyFetch.mock.calls.map(([action]) => action)).toEqual([
      'freedom-portfolio-snapshot', 'freedom-trades', 'freedom-orders-stream'
    ]);
    expect(proxyFetch.mock.calls[0][2]).toEqual({ cache: 'no-store' });
    expect(proxyFetch.mock.calls[1][1]).toEqual({ fromDate: '2026-01-02' });
    expect(proxyFetch.mock.calls[1][2]).toEqual({ cache: 'no-store' });
    expect(proxyFetch.mock.calls[2][2]).toEqual({ cache: 'no-store' });
  });

  it('fetches a date-validated, no-store broker report observation', async () => {
    const observation = {
      reportDate: '2026-12-22',
      timestamp: Date.parse('2026-12-22T00:00:00.000Z'),
      netAssets: 8237.33,
      currency: 'USD',
      source: 'tradenet-broker-report',
      reportType: 'account_at_end',
      timePeriod: '23:59:59',
      receivedAt: Date.parse('2026-12-23T00:10:00.000Z')
    };
    const { runtime, proxyFetch } = createRuntime({
      resolve: () => ({ ok: true, observation })
    });

    await expect(runtime.fetchFreedomTradeNetBrokerReport('2026-12-22')).resolves.toEqual(observation);
    expect(proxyFetch).toHaveBeenCalledWith(
      'freedom-net-assets-report',
      { date: '2026-12-22' },
      { cache: 'no-store', timeoutMs: 40_000 }
    );
    await expect(runtime.fetchFreedomTradeNetBrokerReport('2026-02-30')).rejects.toThrow('valid broker report date');
  });

  it('loads only validated server-captured broker history without caching the response', async () => {
    const valid = {
      reportDate: "2026-12-22",
      timestamp: Date.parse("2026-12-22T00:00:00.000Z"),
      netAssets: 8_237.33,
      currency: "USD",
      source: "tradenet-broker-report",
      reportType: "account_at_end",
      timePeriod: "23:59:59",
      receivedAt: Date.parse("2026-12-23T00:10:00.000Z")
    };
    const { runtime, proxyFetch } = createRuntime({
      resolve: () => ({ ok: true, observations: [valid, { reportDate: "2026-12-23", netAssets: 0 }] })
    });
    await expect(runtime.fetchFreedomTradeNetBrokerNetAssetsHistory()).resolves.toEqual([valid]);
    expect(proxyFetch).toHaveBeenCalledWith(
      "freedom-net-assets-history",
      undefined,
      { cache: "no-store" }
    );
  });

  it('returns the complete validated server history beyond 1,095 observations', async () => {
    const observations = Array.from({ length: 1_100 }, (_, index) => {
      const timestamp = Date.UTC(2020, 0, 1) + index * 86_400_000;
      const reportDate = new Date(timestamp).toISOString().slice(0, 10);
      return {
        reportDate,
        timestamp,
        netAssets: index,
        currency: 'USD',
        source: 'tradenet-broker-report',
        reportType: 'account_at_end',
        timePeriod: '23:59:59',
        receivedAt: timestamp + 1
      };
    });
    const { runtime } = createRuntime({
      resolve: () => ({ ok: true, observations })
    });

    const history = await runtime.fetchFreedomTradeNetBrokerNetAssetsHistory();
    expect(history).toHaveLength(1_100);
    expect(history[0]).toEqual(observations[0]);
    expect(history[1_099]).toEqual(observations[1_099]);
  });

  it('marks successful but invalid historical report payloads as date-specific unavailable', async () => {
    const { runtime } = createRuntime({
      resolve: () => ({ ok: true, observation: null })
    });
    await expect(runtime.fetchFreedomTradeNetBrokerReport('2026-12-22'))
      .rejects.toMatchObject({ code: 'broker_net_assets_report_unavailable' });
  });

  it('rejects incomplete or mismatched broker report responses without fabricating a value', async () => {
    const { runtime } = createRuntime({
      resolve: () => ({ ok: true, observation: { reportDate: '2026-12-22', netAssets: 0 } })
    });
    await expect(runtime.fetchFreedomTradeNetBrokerReport('2026-12-22')).rejects.toThrow('valid broker-reported Net Assets');
  });

  it('forwards an explicit foreground history priority to the shared scheduler', async () => {
    const { runtime, proxyFetch } = createRuntime();
    await runtime.fetchFreedomTradeNetTrades('2026-11-20', 'interactive');
    expect(proxyFetch).toHaveBeenCalledWith(
      'freedom-trades',
      { fromDate: '2026-11-20' },
      { cache: 'no-store', requestPriority: 'interactive' }
    );
  });

  it('bypasses the 45-second stream snapshot cache for explicit portfolio REST refreshes', async () => {
    const rest = { data: { result: { ps: { loaded: true, acc: [], pos: [] } } } };
    const { runtime, proxyFetch } = createRuntime({
      resolve: (action) => action === 'freedom-positions' ? rest : undefined
    });

    await expect(runtime.fetchFreedomTradeNetPositions(true)).resolves.toEqual(rest);
    await expect(runtime.fetchFreedomTradeNetPositions(true)).resolves.toEqual(rest);

    expect(proxyFetch.mock.calls.map(([action]) => action)).toEqual([
      'freedom-positions',
      'freedom-positions'
    ]);
    expect(proxyFetch.mock.calls.every(([, , options]) =>
      (options as { cache?: string } | undefined)?.cache === 'no-store'
    )).toBe(true);
  });

  it('uses the authenticated portfolio WebSocket as primary and returns the normalizer envelope', async () => {
    const data = {
      result: {
        ps: {
          loaded: true,
          acc: [{ curr: 'USD', s: -22299.41, currval: 80.9734 }],
          pos: [{ i: 'GOOGL.US', q: 106, curr: 'USD', mkt_price: 280.49 }]
        }
      }
    };
    const { runtime, proxyFetch, recordMetric } = createRuntime({
      resolve: (action) => action === 'freedom-portfolio-snapshot'
        ? { ok: true, source: 'authenticated_websocket', data }
        : undefined
    });

    const response = { ok: true, source: 'authenticated_websocket', data };
    await expect(runtime.fetchFreedomTradeNetPositions()).resolves.toEqual(response);
    expect(normalizeFreedomPortfolio(response)).toMatchObject({
      loaded: true,
      balances: [{ currency: 'USD', amount: -22299.41 }],
      positions: [{ ticker: 'GOOGL.US', quantity: 106, marketPrice: 280.49 }]
    });
    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(proxyFetch).toHaveBeenCalledWith('freedom-portfolio-snapshot', undefined, { cache: 'no-store' });
    expect(recordMetric).toHaveBeenCalledWith('broker_portfolio_source', {
      source: 'websocket_snapshot',
      account_count: 1,
      position_count: 1
    });
  });

  it('reuses the initial portfolio WebSocket snapshot without recurring REST backups', async () => {
    const websocket = {
      ok: true,
      source: 'authenticated_websocket',
      data: { result: { ps: { loaded: true, acc: [], pos: [] } } }
    };
    const rest = { ok: true, data: { result: { ps: { loaded: true, acc: [], pos: [] } } } };
    const { runtime, proxyFetch, recordMetric } = createRuntime({
      resolve: (action) => action === 'freedom-portfolio-snapshot' ? websocket : action === 'freedom-positions' ? rest : undefined
    });

    await expect(runtime.fetchFreedomTradeNetPositions()).resolves.toEqual(websocket);
    await expect(runtime.fetchFreedomTradeNetPositions()).resolves.toEqual(websocket);
    await expect(runtime.fetchFreedomTradeNetPositions()).resolves.toEqual(websocket);

    expect(proxyFetch.mock.calls.map(([action]) => action)).toEqual([
      'freedom-portfolio-snapshot'
    ]);
    expect(recordMetric).toHaveBeenCalledWith('stream_snapshot_cache_hit', {
      operation: 'freedom_portfolio'
    });
  });

  it('falls back to getPositionJson when the WebSocket portfolio snapshot is unavailable or incomplete', async () => {
    const rest = { data: { result: { ps: { loaded: true, acc: [], pos: [] } } } };
    const { runtime, proxyFetch, recordMetric } = createRuntime({
      resolve: (action) => action === 'freedom-portfolio-snapshot'
        ? { ok: false, error: 'socket timed out' }
        : action === 'freedom-positions' ? rest : undefined
    });

    await expect(runtime.fetchFreedomTradeNetPositions()).resolves.toEqual(rest);
    await expect(runtime.fetchFreedomTradeNetPositions()).resolves.toEqual(rest);
    expect(proxyFetch.mock.calls.map(([action]) => action)).toEqual([
      'freedom-portfolio-snapshot', 'freedom-positions'
    ]);
    expect(proxyFetch.mock.calls.every(([, , options]) =>
      (options as { cache?: string } | undefined)?.cache === 'no-store'
    )).toBe(true);
    expect(recordMetric).toHaveBeenCalledWith('provider_fallback', {
      operation: 'freedom_portfolio',
      from: 'websocket_snapshot',
      to: 'rest'
    });
    expect(recordMetric).toHaveBeenCalledWith('stream_snapshot_cache_hit', {
      operation: 'freedom_portfolio'
    });
  });

  it('falls back when a successful WebSocket response is missing a loaded USD snapshot envelope', async () => {
    const rest = { data: { result: { ps: { loaded: true, acc: [], pos: [] } } } };
    const { runtime, proxyFetch } = createRuntime({
      resolve: (action) => action === 'freedom-portfolio-snapshot'
        ? { ok: true, source: 'authenticated_websocket', data: { result: { ps: { loaded: false, acc: [], pos: [] } } } }
        : action === 'freedom-positions' ? rest : undefined
    });

    await expect(runtime.fetchFreedomTradeNetPositions()).resolves.toEqual(rest);
    expect(proxyFetch.mock.calls.map(([action]) => action)).toEqual([
      'freedom-portfolio-snapshot', 'freedom-positions'
    ]);
  });

  it('uses the REST active-orders fallback only once when the initial WebSocket snapshot fails', async () => {
    const restSnapshot = { orders: { order: [{ order_id: 'rest-1', instr: 'GOOGL.US' }] } };
    const proxyFetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'WebSocket snapshot timed out.' })
      .mockResolvedValue(restSnapshot);
    const recordMetric = vi.fn();
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A',
      recordMetric
    });

    await expect(runtime.fetchFreedomTradeNetActiveOrders()).resolves.toEqual(restSnapshot);
    await expect(runtime.fetchFreedomTradeNetActiveOrders()).resolves.toEqual(restSnapshot);
    expect(proxyFetch.mock.calls.map(([action]) => action)).toEqual([
      'freedom-orders-stream', 'freedom-orders'
    ]);
    expect(proxyFetch.mock.calls[0][2]).toEqual({ cache: 'no-store' });
    expect(proxyFetch.mock.calls.slice(1).every(([action, params, options]) =>
      action === 'freedom-orders' &&
      (params as { active_only?: number } | undefined)?.active_only === 1 &&
      (options as { cache?: string } | undefined)?.cache === 'no-store'
    )).toBe(true);
    expect(recordMetric).toHaveBeenCalledWith('provider_fallback', {
      operation: 'freedom_active_orders',
      from: 'websocket_snapshot',
      to: 'rest'
    });
    expect(recordMetric).toHaveBeenCalledWith('stream_snapshot_cache_hit', {
      operation: 'freedom_active_orders'
    });
  });

  it('reuses the initial active-orders WebSocket snapshot without recurring REST backups', async () => {
    const websocket = { ok: true, data: { orders: { order: [] } } };
    const rest = { orders: { order: [{ order_id: 'rest-order', instr: 'GOOGL.US' }] } };
    const { runtime, proxyFetch, recordMetric } = createRuntime({
      resolve: (action) => action === 'freedom-orders-stream' ? websocket : action === 'freedom-orders' ? rest : undefined
    });

    await expect(runtime.fetchFreedomTradeNetActiveOrders()).resolves.toEqual(websocket.data);
    await expect(runtime.fetchFreedomTradeNetActiveOrders()).resolves.toEqual(websocket.data);
    await expect(runtime.fetchFreedomTradeNetActiveOrders()).resolves.toEqual(websocket.data);

    expect(proxyFetch.mock.calls.map(([action]) => action)).toEqual([
      'freedom-orders-stream'
    ]);
    expect(recordMetric).toHaveBeenCalledWith('stream_snapshot_cache_hit', {
      operation: 'freedom_active_orders'
    });
  });

  it('returns the sanitized WebSocket order snapshot for the existing normalizer', async () => {
    const data = { orders: { order: [{
      order_id: 'active-1', instr: 'GOOGL.US', oper: 3, type: 4,
      p: 335, q: 68, leaves_qty: 68, stat: '10'
    }] } };
    const proxyFetch = vi.fn().mockResolvedValue({ ok: true, data });
    const recordMetric = vi.fn();
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A',
      recordMetric
    });

    await expect(runtime.fetchFreedomTradeNetActiveOrders()).resolves.toEqual(data);
    expect(proxyFetch).toHaveBeenCalledWith('freedom-orders-stream', undefined, { cache: 'no-store' });
    expect(recordMetric).toHaveBeenCalledWith('broker_orders_source', {
      source: 'websocket_snapshot',
      order_count: 1
    });
  });

  it('uses a valid empty WebSocket order snapshot without treating it as a failure', async () => {
    const emptySnapshot = { ok: true, data: { orders: { order: [] } } };
    const proxyFetch = vi.fn().mockResolvedValue(emptySnapshot);
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A'
    });

    await expect(runtime.fetchFreedomTradeNetActiveOrders()).resolves.toEqual(emptySnapshot.data);
    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(proxyFetch).toHaveBeenCalledWith('freedom-orders-stream', undefined, { cache: 'no-store' });
  });

  it('requests a q stream once per ticker and coalesces concurrent requests', async () => {
    let resolveQuote!: (value: unknown) => void;
    const proxyFetch = vi.fn(() => new Promise((resolve) => { resolveQuote = resolve; }));
    const recordMetric = vi.fn();
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A',
      recordMetric
    });

    const first = runtime.fetchFreedomTradeNetQuoteStreamOnce('googl.us');
    const concurrent = runtime.fetchFreedomTradeNetQuoteStreamOnce('GOOGL');
    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(proxyFetch).toHaveBeenCalledWith(
      'freedom-quote-stream',
      { symbol: 'GOOGL.US' },
      { cache: 'no-store', signal: expect.any(AbortSignal) }
    );
    const quote = { ok: true, source: 'authenticated_websocket', symbol: 'GOOGL.US' };
    resolveQuote(quote);
    await expect(Promise.all([first, concurrent])).resolves.toEqual([quote, quote]);

    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('GOOGL.US')).resolves.toEqual(quote);
    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(recordMetric).toHaveBeenCalledWith('stream_snapshot_cache_hit', {
      operation: 'freedom_quote'
    });
  });

  it('coalesces a failed q snapshot during cooldown and retries after the negative-cache window', async () => {
    let now = 1_000;
    const proxyFetch = vi.fn()
      .mockRejectedValueOnce(new Error('429 rate limited'))
      .mockResolvedValueOnce({ ok: true, source: 'authenticated_websocket', symbol: 'AAPL.US' });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A',
      now: () => now
    });

    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).rejects.toThrow('429 rate limited');
    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).rejects.toThrow('429 rate limited');
    expect(proxyFetch).toHaveBeenCalledTimes(1);

    now += 5_001;
    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual({
      ok: true, source: 'authenticated_websocket', symbol: 'AAPL.US'
    });
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it('rejects an already-aborted caller without dispatching a quote request', async () => {
    const { runtime, proxyFetch } = createRuntime();
    const controller = new AbortController();
    controller.abort();

    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL', { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  it('lets one subscriber abort while another continues using the coalesced quote request', async () => {
    let resolveShared!: (value: unknown) => void;
    let sharedSignal: AbortSignal | undefined;
    const proxyFetch = vi.fn((_action?: string, _params?: unknown, options?: RequestInit) => {
      sharedSignal = options?.signal ?? undefined;
      return new Promise((resolve) => { resolveShared = resolve; });
    });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A'
    });
    const firstController = new AbortController();
    const secondController = new AbortController();

    const first = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL', { signal: firstController.signal });
    const second = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL', { signal: secondController.signal });
    await Promise.resolve();

    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(sharedSignal).toBeInstanceOf(AbortSignal);
    expect(sharedSignal).not.toBe(firstController.signal);
    firstController.abort();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(sharedSignal?.aborted).toBe(false);

    const quote = { ok: true, source: 'authenticated_websocket', symbol: 'AAPL.US' };
    resolveShared(quote);
    await expect(second).resolves.toEqual(quote);
    expect(sharedSignal?.aborted).toBe(false);
  });

  it('aborts the underlying quote request when every subscriber has cancelled', async () => {
    let sharedSignal: AbortSignal | undefined;
    const proxyFetch = vi.fn((_action?: string, _params?: unknown, options?: RequestInit) => {
      sharedSignal = options?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        sharedSignal?.addEventListener('abort', () => reject(sharedSignal?.reason), { once: true });
      });
    });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A'
    });
    const firstController = new AbortController();
    const secondController = new AbortController();

    const first = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL', { signal: firstController.signal });
    const second = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL', { signal: secondController.signal });
    await Promise.resolve();

    firstController.abort();
    secondController.abort();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(sharedSignal?.aborted).toBe(true);
    expect(proxyFetch).toHaveBeenCalledTimes(1);
  });

  it('times out a shared quote request and permits recovery after the failure cooldown', async () => {
    vi.useFakeTimers();
    try {
      const proxyFetch = vi.fn((_action?: string, _params?: unknown, options?: RequestInit) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
        })
      );
      const runtime = createFreedomBrokerTransportRuntime({
        proxyFetch: proxyFetch as never,
        getActiveGatewaySecret: () => 'token-A'
      });

      const pending = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL');
      const timeoutAssertion = expect(pending).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'TradeNet WebSocket quote request timed out.'
      });
      await vi.advanceTimersByTimeAsync(TRADE_NET_QUOTE_SNAPSHOT_TIMEOUT_MS);
      await timeoutAssertion;
      expect(proxyFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_001);
      proxyFetch.mockResolvedValueOnce({ ok: true, source: 'authenticated_websocket', symbol: 'AAPL.US' });
      await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL'))
        .resolves.toMatchObject({ source: 'authenticated_websocket' });
      expect(proxyFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a response that resolves after the shared deadline even when the transport ignores abort', async () => {
    vi.useFakeTimers();
    try {
      let resolveFirst!: (value: unknown) => void;
      const response = { ok: true, source: 'authenticated_websocket', symbol: 'AAPL.US' };
      const proxyFetch = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
        .mockResolvedValueOnce(response);
      const runtime = createFreedomBrokerTransportRuntime({
        proxyFetch: proxyFetch as never,
        getActiveGatewaySecret: () => 'token-A'
      });

      const pending = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL');
      await vi.advanceTimersByTimeAsync(TRADE_NET_QUOTE_SNAPSHOT_TIMEOUT_MS);
      resolveFirst(response);

      await expect(pending).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'TradeNet WebSocket quote request timed out.'
      });
      expect(proxyFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_001);
      await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual(response);
      expect(proxyFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats session invalidation as cancellation when it follows the transport deadline', async () => {
    vi.useFakeTimers();
    try {
      let secret = 'token-A';
      let resolveFirst!: (value: unknown) => void;
      let calls = 0;
      const proxyFetch = vi.fn(() => {
        calls += 1;
        if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
        return Promise.resolve({ version: 2 });
      });
      const runtime = createFreedomBrokerTransportRuntime({
        proxyFetch: proxyFetch as never,
        getActiveGatewaySecret: () => secret
      });

      const pending = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL');
      await vi.advanceTimersByTimeAsync(TRADE_NET_QUOTE_SNAPSHOT_TIMEOUT_MS);
      secret = 'token-B';
      resolveFirst({ version: 1 });

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual({ version: 2 });
      expect(proxyFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts pending quote subscribers and prevents cache reuse when the active session changes', async () => {
    let secret = 'token-A';
    let sharedSignal: AbortSignal | undefined;
    let calls = 0;
    const proxyFetch = vi.fn((action?: string, params?: unknown, options?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        sharedSignal = options?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          sharedSignal?.addEventListener('abort', () => reject(sharedSignal?.reason), { once: true });
        });
      }
      return Promise.resolve({ action, params });
    });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => secret
    });
    const pending = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL');
    await Promise.resolve();

    secret = 'token-B';
    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL'))
      .resolves.toEqual({ action: 'freedom-quote-stream', params: { symbol: 'AAPL.US' } });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(sharedSignal?.aborted).toBe(true);
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it('rejects a late quote when the credential changes before any new request starts', async () => {
    let secret = 'token-A';
    let resolveRequest!: (value: unknown) => void;
    let calls = 0;
    const proxyFetch = vi.fn(() => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { resolveRequest = resolve; });
      return Promise.resolve({ version: 2 });
    });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => secret
    });

    const pending = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL');
    secret = 'token-B';
    resolveRequest({ version: 1 });

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual({ version: 2 });
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it('aborts a pending quote when the stream snapshot cache is explicitly reset', async () => {
    let sharedSignal: AbortSignal | undefined;
    const proxyFetch = vi.fn((_action?: string, _params?: unknown, options?: RequestInit) => {
      sharedSignal = options?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        sharedSignal?.addEventListener('abort', () => reject(sharedSignal?.reason), { once: true });
      });
    });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A'
    });
    const pending = runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL');
    await Promise.resolve();
    runtime.clearFreedomStreamSnapshotCache();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(sharedSignal?.aborted).toBe(true);
  });

  it('expires successful one-shot account snapshots and allows a bounded refresh', async () => {
    let now = 1_000;
    let version = 0;
    const { runtime, proxyFetch } = createRuntime({
      now: () => now,
      resolve: (action) => action === 'freedom-portfolio-snapshot'
        ? { ok: true, source: 'authenticated_websocket', data: { result: { ps: { loaded: true, acc: [], pos: [] } } }, version: ++version }
        : undefined
    });

    await runtime.fetchFreedomTradeNetPositions();
    await runtime.fetchFreedomTradeNetPositions();
    expect(proxyFetch).toHaveBeenCalledTimes(1);

    now += 45_001;
    await runtime.fetchFreedomTradeNetPositions();
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it('resets one-shot stream guards when the credential changes or request caches are cleared', async () => {
    let secret = 'token-A';
    const proxyFetch = vi.fn()
      .mockResolvedValueOnce({ version: 1 })
      .mockResolvedValueOnce({ version: 2 })
      .mockResolvedValueOnce({ version: 3 });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => secret
    });

    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual({ version: 1 });
    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual({ version: 1 });
    secret = 'token-B';
    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual({ version: 2 });
    runtime.clearFreedomStreamSnapshotCache();
    await expect(runtime.fetchFreedomTradeNetQuoteStreamOnce('AAPL')).resolves.toEqual({ version: 3 });
    expect(proxyFetch).toHaveBeenCalledTimes(3);
  });

  it('caches cashflows by token and normalized date range for five minutes', async () => {
    let now = 100;
    let version = 0;
    const { runtime, proxyFetch } = createRuntime({
      now: () => now,
      resolve: () => ({ version: ++version })
    });
    await expect(runtime.fetchFreedomCashflows(' 2026-01-01 ')).resolves.toEqual({ version: 1 });
    await expect(runtime.fetchFreedomCashflows('2026-01-01')).resolves.toEqual({ version: 1 });
    expect(proxyFetch).toHaveBeenCalledTimes(1);
    now += 5 * 60 * 1000 + 1;
    await expect(runtime.fetchFreedomCashflows('2026-01-01')).resolves.toEqual({ version: 2 });
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps cashflow cache entries isolated by active credential and date range', async () => {
    let token = 'token-A';
    let version = 0;
    const proxyFetch = vi.fn(async () => ({ version: ++version }));
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => token
    });
    await runtime.fetchFreedomCashflows('2026-01-01');
    token = 'token-B';
    await runtime.fetchFreedomCashflows('2026-01-01');
    await runtime.fetchFreedomCashflows('2026-01-02');
    expect(proxyFetch).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent cashflow reads and reports dedup metrics', async () => {
    let resolve!: (value: unknown) => void;
    const proxyFetch = vi.fn(() => new Promise((done) => { resolve = done; }));
    const recordMetric = vi.fn();
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A',
      recordMetric
    });
    const first = runtime.fetchFreedomCashflows('2026-01-01');
    const second = runtime.fetchFreedomCashflows('2026-01-01');
    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(recordMetric).toHaveBeenCalledWith('inflight_dedup', { operation: 'freedom_cashflows' });
    resolve({ rows: [] });
    await expect(Promise.all([first, second])).resolves.toEqual([{ rows: [] }, { rows: [] }]);
  });

  it('does not cache failures and allows a subsequent retry', async () => {
    const proxyFetch = vi.fn()
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce({ rows: ['recovered'] });
    const runtime = createFreedomBrokerTransportRuntime({
      proxyFetch: proxyFetch as never,
      getActiveGatewaySecret: () => 'token-A'
    });
    await expect(runtime.fetchFreedomCashflows()).rejects.toThrow('temporary');
    await expect(runtime.fetchFreedomCashflows()).resolves.toEqual({ rows: ['recovered'] });
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it('clears snapshots and pending request references on reset', async () => {
    let version = 0;
    const { runtime, proxyFetch } = createRuntime({ resolve: () => ({ version: ++version }) });
    await runtime.fetchFreedomCashflows();
    runtime.clearFreedomCashflowCache();
    await runtime.fetchFreedomCashflows();
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });
});
