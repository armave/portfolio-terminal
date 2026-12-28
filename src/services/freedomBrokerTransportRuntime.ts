import type { BrokerExecutionRequestPriority } from '../types/broker';
import { isBrokerNetAssetsObservation } from '../domain/brokerNetAssetsHistory';
import type { BrokerNetAssetsObservation } from '../types/portfolio';
import { TRADE_NET_QUOTE_SNAPSHOT_TIMEOUT_MS } from './tradeNetTimeouts.js';

function toUnknownRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export interface FreedomBrokerTransportRuntimeDependencies {
  proxyFetch: (
    action?: string,
    queryParams?: Record<string, string | number | boolean | undefined | null>,
    fetchOptions?: RequestInit & { secret?: string; state?: Record<string, unknown>; timeoutMs?: number; requestPriority?: BrokerExecutionRequestPriority }
  ) => Promise<unknown>;
  getActiveGatewaySecret: () => string;
  recordMetric?: (metric: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FreedomBrokerTransportRuntime {
  fetchFreedomTradeNetPositions: (forceRest?: boolean) => Promise<unknown>;
  fetchFreedomTradeNetBrokerReport: (reportDate: string) => Promise<BrokerNetAssetsObservation>;
  fetchFreedomTradeNetBrokerNetAssetsHistory: () => Promise<BrokerNetAssetsObservation[]>;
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
  interface StreamSnapshotSubscriber {
    cancel: (reason: unknown) => void;
  }
  interface StreamSnapshotCacheEntry {
    promise: Promise<unknown>;
    pending: boolean;
    expiresAt: number;
    controller?: AbortController;
    subscribers?: Set<StreamSnapshotSubscriber>;
    abandoned?: boolean;
    clearDeadline?: () => void;
  }
  const streamSnapshotRequests = new Map<string, StreamSnapshotCacheEntry>();
  const QUOTE_SNAPSHOT_REQUEST_TIMEOUT_MS = TRADE_NET_QUOTE_SNAPSHOT_TIMEOUT_MS;

  const createAbortError = (reason?: unknown): Error => {
    if (reason && typeof reason === 'object' && (reason as { name?: unknown }).name === 'AbortError') {
      return reason as Error;
    }
    const message = reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.trim()
        ? reason
        : 'Request aborted.';
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
  };

  const isAbortError = (error: unknown): boolean =>
    Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');

  const abortPendingQuoteSnapshots = (reason: unknown): void => {
    const abortError = createAbortError(reason);
    for (const [key, entry] of streamSnapshotRequests) {
      if (!key.startsWith('quote:') || !entry.pending || !entry.controller) continue;
      entry.abandoned = true;
      entry.clearDeadline?.();
      for (const subscriber of [...(entry.subscribers || [])]) subscriber.cancel(abortError);
      if (!entry.controller.signal.aborted) entry.controller.abort(abortError);
    }
  };

  const syncStreamSnapshotScope = (): string => {
    const secret = dependencies.getActiveGatewaySecret().trim();
    if (secret !== streamScopeSecret) {
      abortPendingQuoteSnapshots(new Error('Active Freedom session changed.'));
      streamSnapshotRequests.clear();
      streamScopeSecret = secret;
    }
    return secret;
  };

  const clearFreedomStreamSnapshotCache = (): void => {
    abortPendingQuoteSnapshots(new Error('Freedom stream request cache was reset.'));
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

  const subscribeToQuoteSnapshot = (
    key: string,
    entry: StreamSnapshotCacheEntry,
    signal?: AbortSignal
  ): Promise<unknown> => {
    if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
    if (!entry.pending) return entry.promise;

    return new Promise((resolve, reject) => {
      let settled = false;
      let subscriber: StreamSnapshotSubscriber;
      let onAbort = (): void => {};
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        entry.subscribers?.delete(subscriber);
      };
      subscriber = {
        cancel: (reason) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(reason);
        }
      };
      onAbort = (): void => {
        const reason = createAbortError(signal?.reason);
        subscriber.cancel(reason);
        if (entry.pending && (entry.subscribers?.size || 0) === 0) {
          entry.abandoned = true;
          entry.clearDeadline?.();
          if (streamSnapshotRequests.get(key) === entry) streamSnapshotRequests.delete(key);
          if (entry.controller && !entry.controller.signal.aborted) entry.controller.abort(reason);
        }
      };

      entry.subscribers ??= new Set();
      entry.subscribers.add(subscriber);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();

      entry.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }
      );
    });
  };

  const runCachedQuoteSnapshot = (
    key: string,
    request: (signal: AbortSignal) => Promise<unknown>,
    callerSignal?: AbortSignal
  ): Promise<unknown> => {
    if (callerSignal?.aborted) return Promise.reject(createAbortError(callerSignal.reason));
    syncStreamSnapshotScope();

    const cached = streamSnapshotRequests.get(key);
    if (cached && (cached.pending || cached.expiresAt > now())) {
      dependencies.recordMetric?.('stream_snapshot_cache_hit', { operation: 'freedom_quote' });
      if (cached.pending && cached.controller) return subscribeToQuoteSnapshot(key, cached, callerSignal);
      return cached.promise;
    }

    const requestScopeSecret = streamScopeSecret;
    const controller = new AbortController();
    const timeoutError = new Error('TradeNet WebSocket quote request timed out.');
    timeoutError.name = 'TimeoutError';
    const entry: StreamSnapshotCacheEntry = {
      promise: Promise.resolve(undefined),
      pending: true,
      expiresAt: Number.POSITIVE_INFINITY,
      controller,
      subscribers: new Set(),
      abandoned: false
    };
    const deadline = setTimeout(() => controller.abort(timeoutError), QUOTE_SNAPSHOT_REQUEST_TIMEOUT_MS);
    entry.clearDeadline = () => clearTimeout(deadline);

    const isCurrentRequest = (): boolean =>
      !entry.abandoned &&
      streamSnapshotRequests.get(key) === entry &&
      dependencies.getActiveGatewaySecret().trim() === requestScopeSecret;

    const abandonRequest = (reason: unknown): Error => {
      const abortError = createAbortError(reason);
      entry.pending = false;
      entry.abandoned = true;
      entry.clearDeadline?.();
      if (streamSnapshotRequests.get(key) === entry) streamSnapshotRequests.delete(key);
      for (const subscriber of [...(entry.subscribers || [])]) subscriber.cancel(abortError);
      if (!controller.signal.aborted) controller.abort(abortError);
      return abortError;
    };

    let resolveRequest!: (value: unknown | PromiseLike<unknown>) => void;
    let rejectRequest!: (reason?: unknown) => void;
    const requestResult = new Promise<unknown>((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    const pending = requestResult.then(
      (data) => {
        // Session invalidation wins over a timeout that happened earlier. A
        // stale-session request must never become a REST-fallback trigger.
        if (!isCurrentRequest()) {
          throw abandonRequest(new Error('Active Freedom session changed before quote acceptance.'));
        }
        // A transport is allowed to ignore AbortSignal. The local deadline is
        // still authoritative: a response that settles after it cannot become
        // a successful observation or enter the completed-response cache.
        if (controller.signal.reason === timeoutError) {
          entry.pending = false;
          entry.clearDeadline?.();
          entry.expiresAt = now() + STREAM_SNAPSHOT_FAILURE_COOLDOWN_MS;
          throw timeoutError;
        }
        if (controller.signal.aborted) {
          throw abandonRequest(controller.signal.reason);
        }
        entry.pending = false;
        entry.clearDeadline?.();
        entry.expiresAt = now() + STREAM_SNAPSHOT_SUCCESS_TTL_MS;
        return data;
      },
      (error: unknown) => {
        if (!isCurrentRequest()) {
          throw abandonRequest(new Error('Active Freedom session changed.'));
        }
        if (controller.signal.reason === timeoutError) {
          entry.pending = false;
          entry.clearDeadline?.();
          entry.expiresAt = now() + STREAM_SNAPSHOT_FAILURE_COOLDOWN_MS;
          throw timeoutError;
        }
        if (controller.signal.aborted || isAbortError(error)) {
          throw abandonRequest(isAbortError(error) ? error : controller.signal.reason);
        }
        entry.pending = false;
        entry.clearDeadline?.();
        entry.expiresAt = now() + STREAM_SNAPSHOT_FAILURE_COOLDOWN_MS;
        throw error;
      }
    );
    entry.promise = pending;
    streamSnapshotRequests.set(key, entry);

    // Start the shared network operation synchronously, preserving the existing
    // one-shot transport contract while ensuring subscribers attach before its
    // promise can settle.
    try {
      if (controller.signal.aborted) throw createAbortError(controller.signal.reason);
      if (dependencies.getActiveGatewaySecret().trim() !== requestScopeSecret) {
        throw createAbortError(new Error('Active Freedom session changed before quote dispatch.'));
      }
      resolveRequest(request(controller.signal));
    } catch (error) {
      rejectRequest(error);
    }

    return subscribeToQuoteSnapshot(key, entry, callerSignal);
  };

  const fetchFreedomTradeNetQuoteStreamOnce = (symbol: string, fetchOptions: RequestInit = {}): Promise<unknown | null> => {
    const normalized = symbol.trim().toUpperCase();
    if (!normalized) return Promise.reject(new Error('A ticker symbol is required.'));
    const ticker = normalized.includes('.') ? normalized : `${normalized}.US`;
    if (!/^[A-Z0-9.^=-]{1,32}$/.test(ticker)) {
      return Promise.reject(new Error('Enter one valid TradeNet ticker symbol.'));
    }
    const { signal: callerSignal, ...requestOptions } = fetchOptions;
    return runCachedQuoteSnapshot(
      `quote:${ticker}`,
      (signal) => dependencies.proxyFetch(
        'freedom-quote-stream',
        { symbol: ticker },
        { ...requestOptions, signal, cache: 'no-store' }
      ),
      callerSignal ?? undefined
    );
  };

  const fetchFreedomTradeNetPositions = (forceRest = false): Promise<unknown> => {
    // An explicit review refresh requires a new broker observation, not the
    // 45-second stream-snapshot reuse path. This direct signed REST read is
    // still session-authenticated and no-store; the broker runtime rejects it
    // if a newer validated live event arrives while the request is pending.
    if (forceRest) {
      return dependencies.proxyFetch('freedom-positions', undefined, { cache: 'no-store' });
    }

    return runStreamSnapshotOnce(
      'portfolio',
      async () => {
        const snapshot = await dependencies.proxyFetch(
          'freedom-portfolio-snapshot',
          undefined,
          { cache: 'no-store' }
        );
        const snapshotRecord = toUnknownRecord(snapshot);
        const snapshotData = toUnknownRecord(snapshotRecord?.data);
        const snapshotResult = toUnknownRecord(snapshotData?.result);
        const portfolio = toUnknownRecord(snapshotResult?.ps);
        if (
          snapshotRecord?.ok !== true ||
          snapshotRecord.source !== 'authenticated_websocket' ||
          portfolio?.loaded !== true ||
          !Array.isArray(portfolio?.acc) ||
          !Array.isArray(portfolio?.pos)
        ) {
          throw new Error(typeof snapshotRecord?.error === 'string' ? snapshotRecord.error : 'TradeNet WebSocket portfolio snapshot is unavailable or incomplete.');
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
  };

  const fetchFreedomTradeNetBrokerReport = async (reportDate: string): Promise<BrokerNetAssetsObservation> => {
    if (typeof reportDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
      throw new Error('A valid broker report date is required.');
    }
    const reportTimestamp = Date.parse(reportDate + 'T00:00:00.000Z');
    if (!Number.isFinite(reportTimestamp) || new Date(reportTimestamp).toISOString().slice(0, 10) !== reportDate) {
      throw new Error('A valid broker report date is required.');
    }

    const response = toUnknownRecord(await dependencies.proxyFetch(
      'freedom-net-assets-report',
      { date: reportDate },
      { cache: 'no-store', timeoutMs: 40_000 }
    ));
    const observation = response?.observation;
    if (response?.ok !== true) {
      throw new Error(typeof response?.error === 'string'
        ? response.error
        : 'TradeNet broker Net Assets report is temporarily unavailable.');
    }
    if (!isBrokerNetAssetsObservation(observation) || observation.reportDate !== reportDate) {
      throw Object.assign(
        new Error('TradeNet did not return a valid broker-reported Net Assets observation.'),
        { code: 'broker_net_assets_report_unavailable' as const }
      );
    }
    return observation;
  };

  const fetchFreedomTradeNetBrokerNetAssetsHistory = async (): Promise<BrokerNetAssetsObservation[]> => {
    const response = toUnknownRecord(await dependencies.proxyFetch(
      "freedom-net-assets-history",
      undefined,
      { cache: "no-store" }
    ));
    if (response?.ok !== true || !Array.isArray(response.observations)) {
      throw new Error(typeof response?.error === "string"
        ? response.error
        : "Stored broker Net Assets history is temporarily unavailable.");
    }
    return response.observations
      .filter(isBrokerNetAssetsObservation)
      .sort((left, right) => left.reportDate.localeCompare(right.reportDate))
      .slice(-1_095);
  };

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
        const snapshotRecord = toUnknownRecord(snapshot);
        const snapshotData = toUnknownRecord(snapshotRecord?.data);
        const orders = toUnknownRecord(snapshotData?.orders);
        const orderRows = orders?.order;
        if (snapshotRecord?.ok !== true || !Array.isArray(orderRows)) {
          throw new Error('TradeNet WebSocket did not return a valid active-orders snapshot.');
        }
        dependencies.recordMetric?.('broker_orders_source', {
          source: 'websocket_snapshot',
          order_count: orderRows.length
        });
        return snapshotData;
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
    fetchFreedomTradeNetBrokerReport,
    fetchFreedomTradeNetBrokerNetAssetsHistory,
    fetchFreedomTradeNetTrades,
    fetchFreedomTradeNetActiveOrders,
    fetchFreedomTradeNetQuoteStreamOnce,
    fetchFreedomCashflows,
    clearFreedomCashflowCache,
    clearFreedomStreamSnapshotCache
  };
}
