import type { BrokerExecutionRequestPriority } from '../types/broker';

export interface FreedomBrokerTransportRuntimeDependencies {
  proxyFetch: (
    action?: string,
    queryParams?: Record<string, string | number | boolean | undefined | null>,
    fetchOptions?: RequestInit & { secret?: string; state?: Record<string, any>; requestPriority?: BrokerExecutionRequestPriority }
  ) => Promise<any>;
  getActiveGatewaySecret: () => string;
  recordMetric?: (metric: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FreedomBrokerTransportRuntime {
  fetchFreedomTradeNetPositions: () => Promise<unknown>;
  fetchFreedomTradeNetTrades: (fromDate?: string, priority?: BrokerExecutionRequestPriority) => Promise<unknown>;
  fetchFreedomTradeNetActiveOrders: () => Promise<unknown>;
  fetchFreedomTradeNetQuoteStreamOnce: (symbol: string, fetchOptions?: RequestInit) => Promise<unknown | null>;
  fetchFreedomCashflows: (fromDate?: string) => Promise<unknown>;
  clearFreedomCashflowCache: () => void;
  clearFreedomStreamSnapshotCache: () => void;
}

/** Owns the read-only Freedom TradeNet transport and account-scoped cashflow cache. */
export function createFreedomBrokerTransportRuntime(
  dependencies: FreedomBrokerTransportRuntimeDependencies
): FreedomBrokerTransportRuntime {
  const now = dependencies.now || Date.now;
  const FREEDOM_CASHFLOW_CACHE_TTL_MS = 5 * 60 * 1000;
  const STREAM_SNAPSHOT_SUCCESS_TTL_MS = 45_000;
  const STREAM_SNAPSHOT_FAILURE_COOLDOWN_MS = 5_000;
  const MAX_STREAM_SNAPSHOT_CACHE_ENTRIES = 64;
  let freedomCashflowCache: { secret: string; fromDate?: string; expiresAt: number; data: unknown } | null = null;
  let freedomCashflowRequest: { secret: string; fromDate?: string; promise: Promise<unknown> } | null = null;
  let streamScopeSecret = dependencies.getActiveGatewaySecret().trim();
  interface StreamSnapshotCacheEntry {
    promise: Promise<unknown>;
    pending: boolean;
    expiresAt: number;
  }
  const streamSnapshotRequests = new Map<string, StreamSnapshotCacheEntry>();

  const syncStreamSnapshotScope = (): string => {
    const secret = dependencies.getActiveGatewaySecret().trim();
    if (secret !== streamScopeSecret) {
      streamSnapshotRequests.clear();
      streamScopeSecret = secret;
    }
    return secret;
  };

  const clearFreedomStreamSnapshotCache = (): void => {
    streamSnapshotRequests.clear();
    streamScopeSecret = dependencies.getActiveGatewaySecret().trim();
  };

  const runCachedStreamSnapshot = (
    key: string,
    request: () => Promise<unknown>,
    operation: string
  ): Promise<unknown> => {
    syncStreamSnapshotScope();
    const cached = streamSnapshotRequests.get(key);
    if (cached && (cached.pending || cached.expiresAt > now())) {
      dependencies.recordMetric?.('stream_snapshot_cache_hit', { operation });
      return cached.promise;
    }

    const entry: StreamSnapshotCacheEntry = {
      promise: Promise.resolve(undefined),
      pending: true,
      expiresAt: Number.POSITIVE_INFINITY
    };
    let requested: Promise<unknown>;
    try {
      requested = request();
    } catch (error) {
      requested = Promise.reject(error);
    }
    const pending = Promise.resolve(requested).then(
      (data) => {
        entry.pending = false;
        entry.expiresAt = now() + STREAM_SNAPSHOT_SUCCESS_TTL_MS;
        return data;
      },
      (error: unknown) => {
        entry.pending = false;
        entry.expiresAt = now() + STREAM_SNAPSHOT_FAILURE_COOLDOWN_MS;
        throw error;
      }
    );
    entry.promise = pending;
    streamSnapshotRequests.set(key, entry);
    while (streamSnapshotRequests.size > MAX_STREAM_SNAPSHOT_CACHE_ENTRIES) {
      const oldestKey = streamSnapshotRequests.keys().next().value;
      if (oldestKey === undefined) break;
      streamSnapshotRequests.delete(oldestKey);
    }
    return pending;
  };

  const runStreamSnapshotOnce = (
    key: string,
    requestSnapshot: () => Promise<unknown>,
    requestRest: () => Promise<unknown>,
    operation: string
  ): Promise<unknown> => runCachedStreamSnapshot(key, async () => {
    try {
      return await requestSnapshot();
    } catch {
      dependencies.recordMetric?.('provider_fallback', {
        operation,
        from: 'websocket_snapshot',
        to: 'rest'
      });
      return requestRest();
    }
  }, operation);

  const fetchFreedomTradeNetQuoteStreamOnce = (symbol: string, fetchOptions: RequestInit = {}): Promise<unknown | null> => {
    const normalized = symbol.trim().toUpperCase();
    if (!normalized) return Promise.reject(new Error('A ticker symbol is required.'));
    const ticker = normalized.includes('.') ? normalized : `${normalized}.US`;
    if (!/^[A-Z0-9.^=-]{1,32}$/.test(ticker)) {
      return Promise.reject(new Error('Enter one valid TradeNet ticker symbol.'));
    }
    return runCachedStreamSnapshot(
      `quote:${ticker}`,
      () => dependencies.proxyFetch(
        'freedom-quote-stream',
        { symbol: ticker },
        { ...fetchOptions, cache: 'no-store' }
      ),
      'freedom_quote'
    );
  };

  const fetchFreedomTradeNetPositions = (): Promise<unknown> =>
    runStreamSnapshotOnce(
      'portfolio',
      async () => {
        const snapshot = await dependencies.proxyFetch(
          'freedom-portfolio-snapshot',
          undefined,
          { cache: 'no-store' }
        );
        const portfolio = snapshot?.data?.result?.ps;
        if (
          snapshot?.ok !== true ||
          snapshot?.source !== 'authenticated_websocket' ||
          portfolio?.loaded !== true ||
          !Array.isArray(portfolio?.acc) ||
          !Array.isArray(portfolio?.pos)
        ) {
          throw new Error(snapshot?.error || 'TradeNet WebSocket portfolio snapshot is unavailable or incomplete.');
        }
        dependencies.recordMetric?.('broker_portfolio_source', {
          source: 'websocket_snapshot',
          account_count: portfolio.acc.length,
          position_count: portfolio.pos.length
        });
        return snapshot;
      },
      () => dependencies.proxyFetch('freedom-positions', undefined, { cache: 'no-store' }),
      'freedom_portfolio'
    );

  const fetchFreedomTradeNetTrades = (
    fromDate?: string,
    priority?: BrokerExecutionRequestPriority
  ): Promise<unknown> => {
    const startDate = typeof fromDate === 'string' && fromDate.trim() ? fromDate.trim() : undefined;
    return dependencies.proxyFetch(
      'freedom-trades',
      startDate ? { fromDate: startDate } : undefined,
      { cache: 'no-store', ...(priority ? { requestPriority: priority } : {}) }
    );
  };

  const fetchFreedomTradeNetActiveOrders = (): Promise<unknown> =>
    runStreamSnapshotOnce(
      'active_orders',
      async () => {
        const snapshot = await dependencies.proxyFetch(
          'freedom-orders-stream',
          undefined,
          { cache: 'no-store' }
        );
        if (snapshot?.ok !== true || !Array.isArray(snapshot?.data?.orders?.order)) {
          throw new Error('TradeNet WebSocket did not return a valid active-orders snapshot.');
        }
        dependencies.recordMetric?.('broker_orders_source', {
          source: 'websocket_snapshot',
          order_count: snapshot.data.orders.order.length
        });
        return snapshot.data;
      },
      () => dependencies.proxyFetch(
        'freedom-orders',
        { active_only: 1 },
        { cache: 'no-store' }
      ),
      'freedom_active_orders'
    );

  const fetchFreedomCashflows = (fromDate?: string): Promise<unknown> => {
    const secret = dependencies.getActiveGatewaySecret().trim();
    const startDate = typeof fromDate === 'string' && fromDate.trim() ? fromDate.trim() : undefined;
    if (
      freedomCashflowCache &&
      freedomCashflowCache.secret === secret &&
      freedomCashflowCache.fromDate === startDate &&
      freedomCashflowCache.expiresAt > now()
    ) {
      dependencies.recordMetric?.('cache_hit', { cache: 'freedom_cashflows' });
      return Promise.resolve(freedomCashflowCache.data);
    }
    if (freedomCashflowRequest?.secret === secret && freedomCashflowRequest.fromDate === startDate) {
      dependencies.recordMetric?.('inflight_dedup', { operation: 'freedom_cashflows' });
      return freedomCashflowRequest.promise;
    }

    const request: Promise<unknown> = dependencies.proxyFetch(
      'freedom-cashflows',
      startDate ? { fromDate: startDate } : {},
      { cache: 'no-store' }
    )
      .then((data: unknown) => {
        freedomCashflowCache = {
          secret,
          fromDate: startDate,
          expiresAt: now() + FREEDOM_CASHFLOW_CACHE_TTL_MS,
          data
        };
        return data;
      })
      .catch((error) => {
        if (error instanceof Error) throw error;
        throw new Error('Failed to fetch Freedom Broker cashflows due to a network error.');
      })
      .finally(() => {
        if (freedomCashflowRequest?.promise === request) freedomCashflowRequest = null;
      });
    freedomCashflowRequest = { secret, fromDate: startDate, promise: request };
    return request;
  };

  const clearFreedomCashflowCache = (): void => {
    freedomCashflowCache = null;
    freedomCashflowRequest = null;
  };

  return {
    fetchFreedomTradeNetPositions,
    fetchFreedomTradeNetTrades,
    fetchFreedomTradeNetActiveOrders,
    fetchFreedomTradeNetQuoteStreamOnce,
    fetchFreedomCashflows,
    clearFreedomCashflowCache,
    clearFreedomStreamSnapshotCache
  };
}
