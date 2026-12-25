import { readAppShellSource } from '../components/appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { FreedomPortfolioSnapshot } from './freedomAccountContracts';
import type { SessionIdentityToken } from '../utils/sessionIdentityGuard';
import { createFreedomTradeNetBrokerAdapter } from './brokerAdapters/freedomTradeNetAdapter';
import {
  createPortfolioBrokerDataRuntime,
  RECENT_EXECUTION_HISTORY_READ_REUSE_MS,
  type PortfolioBrokerDataRuntimeDependencies
} from './portfolioBrokerDataRuntime';
import {
  getFreedomAccountStreamHealth,
  markFreedomAccountStreamSnapshot,
  resetFreedomAccountStreamHealth,
  setFreedomAccountStreamStatus
} from './freedomAccountStreamHealth';

afterEach(() => resetFreedomAccountStreamHealth());

function trade(
  id: string,
  side = 'sell',
  executedAt = '2026-10-28T12:00:00.000Z',
  extra: Partial<FreedomExecutedTrade> = {}
): FreedomExecutedTrade {
  return {
    id,
    ticker: 'AAPL',
    side,
    quantity: 1,
    price: 100,
    currency: 'USD',
    executedAt,
    tradeValue: 100,
    profit: 0,
    marginFee: null,
    commission: 0,
    commissionCurrency: 'USD',
    raw: {},
    ...extra
  };
}

function createFixture(overrides: Partial<PortfolioBrokerDataRuntimeDependencies> = {}) {
  const session: SessionIdentityToken = { identity: 'admin:1', generation: 1 };
  let current = true;
  let saved: FreedomExecutedTrade[] = [];
  let portfolioExecutions: FreedomExecutedTrade[] = [];
  const closedTrades: unknown[] = [];
  const events: Array<{ type: string; payload?: unknown }> = [];
  const snapshot: FreedomPortfolioSnapshot = { loaded: true, balances: [], positions: [] };
  const dependencies: PortfolioBrokerDataRuntimeDependencies = {
    getAccountId: () => 'admin-1',
    isSessionCurrent: () => current,
    restoreGatewaySecret: vi.fn(async () => 'valid-secret'),
    fetchAccountInfo: vi.fn(async () => ({ provider: 'broker' })),
    normalizeAccountInfo: vi.fn(() => snapshot),
    fetchExecutedTrades: vi.fn(async () => []),
    normalizeExecutedTrades: vi.fn((response) => response as FreedomExecutedTrade[]),
    loadSavedBrokerExecutions: () => saved,
    getCurrentBrokerExecutions: () => portfolioExecutions,
    getClosedTrades: () => closedTrades,
    hasHistoryBaseline: vi.fn(() => true),
    markHistoryBaseline: vi.fn(() => true),
    setBrokerExecutions: vi.fn((trades) => { portfolioExecutions = trades; }),
    fetchActiveOrders: vi.fn(async () => ({ orders: [] })),
    normalizeActiveOrders: vi.fn(() => []),
    refreshOrders: vi.fn(async (refresh) => {
      const secret = await refresh.restoreGatewaySecret();
      if (!refresh.isCurrent?.()) return;
      if (!secret.trim()) {
        refresh.onError();
        return;
      }
      refresh.onSuccess(refresh.normalizeActiveOrders(await refresh.fetchActiveOrders()));
    }),
    emit: ((type: string, payload?: unknown) => { events.push({ type, payload }); }) as PortfolioBrokerDataRuntimeDependencies['emit'],
    logError: vi.fn(),
    ...overrides
  };

  return {
    session,
    dependencies,
    events,
    runtime: createPortfolioBrokerDataRuntime(dependencies),
    setCurrent: (value: boolean) => { current = value; },
    setSaved: (value: FreedomExecutedTrade[]) => { saved = value; },
    setPortfolioExecutions: (value: FreedomExecutedTrade[]) => { portfolioExecutions = value; },
    getPortfolioExecutions: () => portfolioExecutions
  };
}

describe('portfolio broker data runtime', () => {
  it('skips one-shot account and orders snapshots after both live channels are current', async () => {
    const fixture = createFixture();
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'orders');

    await expect(Promise.all([
      fixture.runtime.loadFreedomAccount(fixture.session),
      fixture.runtime.loadActiveOrders(fixture.session)
    ])).resolves.toEqual([true, true]);

    expect(fixture.dependencies.fetchAccountInfo).not.toHaveBeenCalled();
    expect(fixture.dependencies.fetchActiveOrders).not.toHaveBeenCalled();
    expect(fixture.events).toEqual([
      { type: 'broker:account-info-refresh-complete', payload: undefined }
    ]);
  });

  it('forces a new REST account snapshot when the live stream already has a current portfolio snapshot', async () => {
    const fixture = createFixture();
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'orders');

    await expect(fixture.runtime.refreshAccountInfo(fixture.session, true)).resolves.toBe(true);

    expect(fixture.dependencies.restoreGatewaySecret).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledWith(true);
    expect(fixture.events).toContainEqual({
      type: 'broker:account-info',
      payload: { loaded: true, balances: [], positions: [] }
    });
  });

  it('coalesces concurrent forced account reads for one session', async () => {
    let releaseFetch!: (value: unknown) => void;
    const fetchAccountInfo = vi.fn(() => new Promise<unknown>((resolve) => { releaseFetch = resolve; }));
    const fixture = createFixture({ fetchAccountInfo });
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');

    const first = fixture.runtime.refreshAccountInfo(fixture.session, true);
    const second = fixture.runtime.refreshAccountInfo(fixture.session, true);
    await vi.waitFor(() => expect(fetchAccountInfo).toHaveBeenCalledOnce());
    releaseFetch({ provider: 'broker' });

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fetchAccountInfo).toHaveBeenCalledOnce();
  });

  it('keeps a newer live portfolio event authoritative over a forced REST response', async () => {
    const fixture = createFixture({
      fetchAccountInfo: vi.fn(async () => {
        markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');
        return { provider: 'broker-rest' };
      })
    });
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');

    await expect(fixture.runtime.refreshAccountInfo(fixture.session, true)).resolves.toBe(true);

    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledOnce();
    expect(fixture.events).toContainEqual({
      type: 'broker:account-info-refresh-complete',
      payload: undefined
    });
    expect(fixture.events).not.toContainEqual(expect.objectContaining({
      type: 'broker:account-info'
    }));
  });

  it('starts one account socket before parallel startup broker reads', async () => {
    const startAccountStream = vi.fn(async (sessionKey: string) => {
      setFreedomAccountStreamStatus(sessionKey, 'connected');
      markFreedomAccountStreamSnapshot(sessionKey, 'portfolio');
      markFreedomAccountStreamSnapshot(sessionKey, 'orders');
      return true;
    });
    const fixture = createFixture({ startAccountStream });

    await expect(Promise.all([
      fixture.runtime.loadFreedomAccount(fixture.session),
      fixture.runtime.loadExecutedTrades(fixture.session),
      fixture.runtime.loadActiveOrders(fixture.session)
    ])).resolves.toEqual([true, true, true]);

    expect(startAccountStream).toHaveBeenCalledTimes(1);
    expect(startAccountStream).toHaveBeenCalledWith('admin:1');
    expect(fixture.dependencies.restoreGatewaySecret).not.toHaveBeenCalled();
    expect(fixture.dependencies.fetchAccountInfo).not.toHaveBeenCalled();
    expect(fixture.dependencies.fetchExecutedTrades).not.toHaveBeenCalled();
    expect(fixture.dependencies.fetchActiveOrders).not.toHaveBeenCalled();
  });

  it('waits for the bounded account-stream startup handshake before the first history baseline fetch', async () => {
    let resolveStreamStart!: (connected: boolean) => void;
    const startAccountStream = vi.fn((_sessionKey: string) =>
      new Promise<boolean>((resolve) => { resolveStreamStart = resolve; })
    );
    const fixture = createFixture({
      hasHistoryBaseline: vi.fn(() => false),
      startAccountStream,
      accountStreamStartupGraceMs: 5_000
    });

    const request = fixture.runtime.loadExecutedTrades(fixture.session);
    await vi.waitFor(() => expect(startAccountStream).toHaveBeenCalledOnce());
    expect(fixture.dependencies.fetchExecutedTrades).not.toHaveBeenCalled();

    resolveStreamStart(false);
    await expect(request).resolves.toBe(true);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledWith(undefined, 'background');
  });

  it('continues the first history backfill after the bounded stream startup grace expires', async () => {
    const fixture = createFixture({
      hasHistoryBaseline: vi.fn(() => false),
      startAccountStream: vi.fn(() => new Promise<boolean>(() => undefined)),
      accountStreamStartupGraceMs: 1
    });

    await expect(fixture.runtime.loadExecutedTrades(fixture.session)).resolves.toBe(true);

    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledWith(undefined, 'background');
  });

  it('fetches the complete first history baseline even when the startup orders snapshot arrived', async () => {
    const startAccountStream = vi.fn(async (sessionKey: string) => {
      setFreedomAccountStreamStatus(sessionKey, 'connected');
      markFreedomAccountStreamSnapshot(sessionKey, 'portfolio');
      markFreedomAccountStreamSnapshot(sessionKey, 'orders');
      return true;
    });
    const fixture = createFixture({
      hasHistoryBaseline: vi.fn(() => false),
      startAccountStream
    });

    await expect(fixture.runtime.loadExecutedTrades(fixture.session)).resolves.toBe(true);

    expect(startAccountStream).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledWith(undefined, 'background');
  });

  it('uses REST until a connected account socket has delivered the required channel snapshots', async () => {
    const startAccountStream = vi.fn(async (sessionKey: string) => {
      setFreedomAccountStreamStatus(sessionKey, 'connected');
      return true;
    });
    const fixture = createFixture({ startAccountStream });

    await expect(Promise.all([
      fixture.runtime.loadFreedomAccount(fixture.session),
      fixture.runtime.loadActiveOrders(fixture.session)
    ])).resolves.toEqual([true, true]);

    expect(startAccountStream).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchActiveOrders).toHaveBeenCalledOnce();
  });

  it('uses account, trades and orders REST backups when the browser stream is provider-blocked', async () => {
    const startAccountStream = vi.fn(async (sessionKey: string) => {
      setFreedomAccountStreamStatus(sessionKey, 'blocked');
      return false;
    });
    const fixture = createFixture({ startAccountStream });

    await expect(Promise.all([
      fixture.runtime.refreshAccountInfo(fixture.session),
      fixture.runtime.loadExecutedTrades(fixture.session),
      fixture.runtime.loadActiveOrders(fixture.session)
    ])).resolves.toEqual([true, true, true]);

    expect(startAccountStream).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.restoreGatewaySecret).toHaveBeenCalled();
    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.fetchActiveOrders).toHaveBeenCalledTimes(1);
    expect(fixture.events).toContainEqual({
      type: 'broker:account-info',
      payload: { loaded: true, balances: [], positions: [] }
    });
    expect(getFreedomAccountStreamHealth(fixture.session.identity).connectionStatus).toBe('blocked');
  });

  it('falls back to broker REST when the persistent account socket cannot connect', async () => {
    const startAccountStream = vi.fn(async () => {
      throw new Error('socket unavailable');
    });
    const fixture = createFixture({ startAccountStream });

    await expect(fixture.runtime.refreshAccountInfo(fixture.session)).resolves.toBe(true);

    expect(startAccountStream).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.restoreGatewaySecret).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.logError).toHaveBeenCalledWith(
      'Unable to establish the persistent TradeNet account stream; continuing with REST fallback.',
      expect.any(Error)
    );
  });

  it('does not delay REST fallback for the full WebSocket connect timeout', async () => {
    const fixture = createFixture({
      accountStreamStartupGraceMs: 1,
      startAccountStream: vi.fn(() => new Promise<boolean>(() => undefined))
    });

    await expect(fixture.runtime.refreshAccountInfo(fixture.session)).resolves.toBe(true);

    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledTimes(1);
  });

  it('backfills executed-trade history even when the live order stream connects', async () => {
    const existingTrade = trade('existing-trade');
    const fixture = createFixture({
      hasHistoryBaseline: vi.fn(() => false),
      fetchExecutedTrades: vi.fn(async () => [existingTrade])
    });
    fixture.setSaved([existingTrade]);
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');

    await expect(fixture.runtime.loadExecutedTrades(fixture.session)).resolves.toBe(true);

    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledWith(undefined, 'background');
    expect(fixture.dependencies.markHistoryBaseline).toHaveBeenCalledWith('admin-1');
    expect(fixture.getPortfolioExecutions()).toEqual([existingTrade]);
  });

  it('keeps scheduled background catch-up stream-first when the account stream is current', async () => {
    const cached = trade('stream-cached-trade');
    const fixture = createFixture();
    fixture.setSaved([cached]);
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'orders');

    await expect(fixture.runtime.refreshExecutedTrades(fixture.session, 'background')).resolves.toBe(true);

    expect(fixture.dependencies.fetchExecutedTrades).not.toHaveBeenCalled();
    expect(fixture.events).toContainEqual({
      type: 'broker:executed-trades',
      payload: [cached]
    });
  });

  it('does not reuse a failed background history read', async () => {
    const existing = trade('existing-history', 'sell', '2026-10-28T12:00:00.000Z');
    const newest = trade('new-sale-after-failure', 'sell', '2026-10-28T13:00:00.000Z');
    const fetchExecutedTrades = vi.fn()
      .mockRejectedValueOnce(new Error('temporary broker outage'))
      .mockResolvedValueOnce([newest]);
    const fixture = createFixture({ fetchExecutedTrades });
    fixture.setSaved([existing]);

    await expect(fixture.runtime.loadExecutedTrades(fixture.session, 'background')).resolves.toBe(false);
    await expect(fixture.runtime.loadExecutedTrades(fixture.session, 'background')).resolves.toBe(true);

    expect(fetchExecutedTrades).toHaveBeenCalledTimes(2);
  });

  it('reuses only a recent successful background incremental read for the same session and cursor', async () => {
    let timestamp = 1_800_000_000_000;
    const existing = trade('existing-history', 'sell', '2026-10-28T12:00:00.000Z');
    const newest = trade('new-same-day-sale', 'sell', '2026-10-28T13:00:00.000Z');
    const fixture = createFixture({
      now: () => timestamp,
      fetchExecutedTrades: vi.fn(async () => [newest])
    });
    fixture.setSaved([existing]);

    await expect(fixture.runtime.loadExecutedTrades(fixture.session, 'background')).resolves.toBe(true);
    await expect(fixture.runtime.loadExecutedTrades(fixture.session, 'background')).resolves.toBe(true);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(1);
    expect(fixture.events[fixture.events.length - 1]).toEqual({
      type: 'broker:executed-trades',
      payload: expect.arrayContaining([expect.objectContaining({ id: 'new-same-day-sale' })])
    });

    // Foreground desk work bypasses the recent background checkpoint.
    await expect(fixture.runtime.refreshExecutedTrades(fixture.session)).resolves.toBe(true);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(2);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenLastCalledWith('2026-10-28', 'interactive');

    // Another session identity cannot inherit the first session's success.
    await expect(fixture.runtime.loadExecutedTrades({
      identity: 'admin:2',
      generation: 2
    }, 'background')).resolves.toBe(true);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(3);

    timestamp += RECENT_EXECUTION_HISTORY_READ_REUSE_MS + 1;
    await expect(fixture.runtime.loadExecutedTrades(fixture.session, 'background')).resolves.toBe(true);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(4);
  });

  it('does not let a foreground desk read join an in-flight background incremental read', async () => {
    const existing = trade('existing-history', 'sell', '2026-10-28T12:00:00.000Z');
    const backgroundSale = trade('background-sale', 'sell', '2026-10-28T13:00:00.000Z');
    const interactiveSale = trade('interactive-sale', 'sell', '2026-10-28T14:00:00.000Z');
    const pendingResponses: Array<(value: unknown) => void> = [];
    const fetchExecutedTrades = vi.fn(
      (_fromDate?: string, _priority?: 'background' | 'interactive') =>
        new Promise<unknown>((resolve) => pendingResponses.push(resolve))
    );
    const fixture = createFixture({ fetchExecutedTrades });
    fixture.setSaved([existing]);

    const backgroundRequest = fixture.runtime.loadExecutedTrades(fixture.session, 'background');
    await vi.waitFor(() => expect(fetchExecutedTrades).toHaveBeenCalledTimes(1));

    const interactiveRequest = fixture.runtime.loadExecutedTrades(fixture.session, 'interactive');
    await vi.waitFor(() => expect(fetchExecutedTrades).toHaveBeenCalledTimes(2));

    expect(fetchExecutedTrades).toHaveBeenNthCalledWith(1, '2026-10-28', 'background');
    expect(fetchExecutedTrades).toHaveBeenNthCalledWith(2, '2026-10-28', 'interactive');

    // Resolve the interactive request first; the later background response
    // must merge with it rather than replacing its execution row.
    pendingResponses[1]([interactiveSale]);
    await expect(interactiveRequest).resolves.toBe(true);
    pendingResponses[0]([backgroundSale]);
    await expect(backgroundRequest).resolves.toBe(true);

    expect(fixture.getPortfolioExecutions()).toEqual(expect.arrayContaining([
      existing,
      interactiveSale,
      backgroundSale
    ]));
  });

  it('performs a bounded REST catch-up for explicit Manual Sync while the account stream is connected', async () => {
    const existing = trade('existing-history');
    const newest = trade('new-manual-sale', 'sell', '2026-11-18T12:00:00.000Z');
    const fixture = createFixture({
      fetchExecutedTrades: vi.fn(async () => [newest])
    });
    fixture.setSaved([existing]);
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');

    await expect(fixture.runtime.refreshExecutedTrades(fixture.session)).resolves.toBe(true);

    expect(fixture.dependencies.restoreGatewaySecret).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledWith('2026-10-28', 'interactive');
    expect(fixture.getPortfolioExecutions()).toEqual(expect.arrayContaining([existing, newest]));
    expect(fixture.events).toContainEqual({
      type: 'broker:executed-trades',
      payload: fixture.getPortfolioExecutions()
    });
  });

  it('coalesces concurrent Manual Sync history catch-ups for the same session', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    const fixture = createFixture({
      fetchExecutedTrades: vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }))
    });
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');

    const first = fixture.runtime.refreshExecutedTrades(fixture.session);
    const second = fixture.runtime.refreshExecutedTrades(fixture.session);
    await vi.waitFor(() => expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(1));
    resolveFetch?.([trade('coalesced-manual-sale')]);

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer live execution update when the manual REST catch-up resolves afterward', async () => {
    const original = trade('shared-live-id', 'sell', '2026-11-10T12:00:00.000Z', { price: 100, profit: 5 });
    const liveUpdated = trade('shared-live-id', 'sell', '2026-11-10T12:00:00.000Z', { price: 125, profit: 30 });
    const staleRestRow = trade('shared-live-id', 'sell', '2026-11-10T12:00:00.000Z', { price: 110, profit: 15 });
    const fixture = createFixture({
      fetchExecutedTrades: vi.fn(async () => {
        fixture.setPortfolioExecutions([liveUpdated]);
        markFreedomAccountStreamSnapshot(fixture.session.identity, 'orders');
        return [staleRestRow];
      })
    });
    fixture.setPortfolioExecutions([original]);
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');

    await expect(fixture.runtime.refreshExecutedTrades(fixture.session)).resolves.toBe(true);

    expect(fixture.getPortfolioExecutions()).toEqual([
      expect.objectContaining({ id: 'shared-live-id', price: 125, profit: 30 })
    ]);
  });

  it('rejects a partial broker snapshot and retains the previous account state', async () => {
    const fixture = createFixture({
      fetchAccountInfo: vi.fn(async () => ({
        data: { result: { ps: {
          loaded: true,
          acc: [{ curr: 'USD', s: true, currval: false }],
          pos: [{ curr: 'USD', i: 'AAPL.US', q: 2, mkt_price: 190 }]
        } } }
      })),
      normalizeAccountInfo: undefined,
      brokerAdapter: createFreedomTradeNetBrokerAdapter()
    });

    await expect(fixture.runtime.refreshAccountInfo(fixture.session)).resolves.toBe(false);
    expect(fixture.events.map((event) => event.type)).toEqual([
      'broker:account-info-refreshing',
      'broker:account-info-error'
    ]);
    expect(fixture.events[1].payload).toMatchObject({
      provider: 'freedom-tradenet',
      quality: 'partial',
      source: 'rest',
      warnings: expect.arrayContaining([
        'TradeNet USD balance row without a valid amount was excluded.'
      ])
    });
    expect(fixture.events).not.toContainEqual(expect.objectContaining({ type: 'broker:account-info' }));
  });

  it('completes the balance refresh lifecycle when the live portfolio snapshot is already applied', async () => {
    const fixture = createFixture();
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');

    await expect(fixture.runtime.refreshAccountInfo(fixture.session)).resolves.toBe(true);

    expect(fixture.dependencies.fetchAccountInfo).not.toHaveBeenCalled();
    expect(fixture.events).toEqual([
      { type: 'broker:account-info-refresh-complete', payload: undefined }
    ]);
  });

  it('uses a bounded REST catch-up when the upstream reconnects behind an open browser socket', async () => {
    const fixture = createFixture();
    const cachedTrade = trade('cached-sell');
    fixture.setSaved([cachedTrade]);
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    setFreedomAccountStreamStatus(fixture.session.identity, 'reconnecting');

    await expect(Promise.all([
      fixture.runtime.loadFreedomAccount(fixture.session),
      fixture.runtime.loadExecutedTrades(fixture.session),
      fixture.runtime.loadActiveOrders(fixture.session)
    ])).resolves.toEqual([true, true, true]);

    expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledOnce();
    expect(fixture.dependencies.fetchActiveOrders).toHaveBeenCalledOnce();
    expect(fixture.dependencies.restoreGatewaySecret).toHaveBeenCalledTimes(3);
    expect(fixture.events).toContainEqual({ type: 'broker:executed-trades', payload: [cachedTrade] });
  });

  it('discards a portfolio snapshot that resolves after a newer live portfolio event', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    const fixture = createFixture({
      fetchAccountInfo: vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }))
    });
    setFreedomAccountStreamStatus(fixture.session.identity, 'disconnected');

    const request = fixture.runtime.loadFreedomAccount(fixture.session);
    await vi.waitFor(() => expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledTimes(1));
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');
    resolveFetch?.({ raw: 'stale one-shot snapshot' });

    await expect(request).resolves.toBe(true);
    expect(fixture.events).toEqual([
      { type: 'broker:account-info-refreshing', payload: undefined },
      { type: 'broker:account-info-refresh-complete', payload: undefined }
    ]);
  });

  it('discards an orders snapshot and embedded fills that resolve after a newer live orders event', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    const fixture = createFixture({
      fetchActiveOrders: vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }))
    });
    setFreedomAccountStreamStatus(fixture.session.identity, 'disconnected');

    const request = fixture.runtime.loadActiveOrders(fixture.session);
    await vi.waitFor(() => expect(fixture.dependencies.fetchActiveOrders).toHaveBeenCalledTimes(1));
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'orders');
    resolveFetch?.({
      orders: { order: [{ order_id: 'stale-order' }] },
      trades: { trade: [{ id: 'stale-fill' }] }
    });

    await expect(request).resolves.toBe(true);
    expect(fixture.events).not.toContainEqual(expect.objectContaining({ type: 'broker:active-orders' }));
    expect(fixture.events).not.toContainEqual(expect.objectContaining({ type: 'broker:executed-trades' }));
    expect(fixture.getPortfolioExecutions()).toEqual([]);
  });

  it('coalesces concurrent account-info reads for the same session', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    const fixture = createFixture({
      fetchAccountInfo: vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }))
    });

    const first = fixture.runtime.loadFreedomAccount(fixture.session);
    const second = fixture.runtime.loadFreedomAccount(fixture.session);

    expect(fixture.events).toEqual([{ type: 'broker:account-info-refreshing' }]);
    await vi.waitFor(() => expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledTimes(1));

    resolveFetch?.({ raw: true });
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fixture.events[1]).toEqual({
      type: 'broker:account-info',
      payload: { loaded: true, balances: [], positions: [] }
    });
    expect(fixture.events[2]).toMatchObject({
      type: 'broker:account-info-snapshot',
      payload: {
        provider: 'freedom-tradenet',
        quality: 'empty',
        source: 'rest',
        data: { loaded: true, balances: [], positions: [] },
        warnings: []
      }
    });
  });

  it('does not publish an account snapshot after the account session changes', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    const fixture = createFixture({
      fetchAccountInfo: vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }))
    });

    const request = fixture.runtime.loadFreedomAccount(fixture.session);
    await vi.waitFor(() => expect(fixture.dependencies.fetchAccountInfo).toHaveBeenCalledTimes(1));
    fixture.setCurrent(false);
    resolveFetch?.({ raw: true });

    await expect(request).resolves.toBe(false);
    expect(fixture.events).toEqual([{ type: 'broker:account-info-refreshing' }]);
  });

  it('merges incremental executions and preserves previously allocated margin fees', async () => {
    const oldSale = trade('sale-1', 'sell', '2026-10-27T12:00:00.000Z', {
      marginFeeAllocations: { 'guest-1': 2.5 }
    });
    const fixture = createFixture({
      hasHistoryBaseline: vi.fn(() => true),
      fetchExecutedTrades: vi.fn(async () => [
        trade('sale-1', 'sell', '2026-10-27T12:00:00.000Z'),
        trade('sale-2', 'sell', '2026-10-28T12:00:00.000Z')
      ])
    });
    fixture.setSaved([oldSale]);

    await expect(fixture.runtime.loadExecutedTrades(fixture.session)).resolves.toBe(true);

    expect(fixture.dependencies.fetchExecutedTrades).toHaveBeenCalledWith('2026-10-27', 'background');
    expect(fixture.getPortfolioExecutions()).toHaveLength(2);
    expect(fixture.getPortfolioExecutions()[0].marginFeeAllocations).toEqual({ 'guest-1': 2.5 });
    expect(fixture.events[fixture.events.length - 1]?.type).toBe('broker:executed-trades');
  });

  it('merges executions embedded in the authenticated orders snapshot into canonical history', async () => {
    const oldTrade = trade('history-existing', 'buy', '2026-10-30T10:00:00.000Z');
    const fill = {
      id: 'trade-from-order-1',
      order_id: 'order-77',
      instr: 'GOOGL.US',
      side: 'SELL',
      curr: 'USD',
      date: '2026-11-03T09:40:00',
      p: 352.5,
      q: 2,
      v: 705,
      profit: 12.5
    };
    const fixture = createFixture({
      fetchActiveOrders: vi.fn(async () => ({
        orders: { order: [{ order_id: 'order-77', instr: 'GOOGL.US' }] },
        trades: { trade: [fill] }
      })),
      normalizeActiveOrders: vi.fn(() => [{ id: 'order-77' }] as never)
    });
    fixture.setSaved([oldTrade]);

    await expect(fixture.runtime.loadActiveOrders(fixture.session)).resolves.toBe(true);

    expect(fixture.dependencies.fetchExecutedTrades).not.toHaveBeenCalled();
    expect(fixture.getPortfolioExecutions()).toHaveLength(2);
    expect(fixture.getPortfolioExecutions()).toEqual(expect.arrayContaining([
      oldTrade,
      expect.objectContaining({
        id: 'trade-from-order-1',
        ticker: 'GOOGL.US',
        side: 'SELL',
        quantity: 2,
        price: 352.5,
        currency: 'USD',
        executedAt: '2026-11-03T09:40:00',
        tradeValue: 705,
        profit: 12.5
      })
    ]));
    expect(fixture.events).toContainEqual({
      type: 'broker:executed-trades',
      payload: fixture.getPortfolioExecutions()
    });
    expect(fixture.events).toContainEqual({
      type: 'broker:active-orders',
      payload: [{ id: 'order-77' }]
    });
  });

  it('deduplicates the same TradeNet fill ID when the orders snapshot is replayed', async () => {
    const fill = {
      id: 'trade-replayed-1',
      order_id: 'order-88',
      instr: 'AAPL.US',
      side: 'BUY',
      curr: 'USD',
      date: '2026-11-03T09:41:00',
      p: 210,
      q: 1,
      v: 210
    };
    const fetchActiveOrders = vi.fn(async () => ({
      orders: { order: [] },
      trades: { trade: [fill] }
    }));
    const fixture = createFixture({
      fetchActiveOrders,
      normalizeActiveOrders: vi.fn(() => [] as never)
    });

    await expect(fixture.runtime.loadActiveOrders(fixture.session)).resolves.toBe(true);
    const firstHistory = fixture.getPortfolioExecutions();
    await expect(fixture.runtime.loadActiveOrders(fixture.session)).resolves.toBe(true);

    expect(fetchActiveOrders).toHaveBeenCalledTimes(2);
    expect(fixture.getPortfolioExecutions()).toHaveLength(1);
    expect(fixture.getPortfolioExecutions()[0].id).toBe('trade-replayed-1');
    expect(fixture.events.filter((event) => event.type === 'broker:executed-trades')).toHaveLength(1);
    expect(firstHistory).toEqual(fixture.getPortfolioExecutions());
  });

  it('marks a missing broker secret as a history error without calling the provider', async () => {
    const fixture = createFixture({
      restoreGatewaySecret: vi.fn(async () => '')
    });

    await expect(fixture.runtime.loadExecutedTrades(fixture.session)).resolves.toBe(false);

    expect(fixture.dependencies.fetchExecutedTrades).not.toHaveBeenCalled();
    expect(fixture.events).toContainEqual({ type: 'broker:executed-trades-error' });
  });

  it('does not write or publish history after the session changes during the provider read', async () => {
    const fixture = createFixture({
      fetchExecutedTrades: vi.fn(async () => {
        fixture.setCurrent(false);
        return [trade('late-sale')];
      })
    });

    await expect(fixture.runtime.loadExecutedTrades(fixture.session)).resolves.toBe(false);

    expect(fixture.dependencies.setBrokerExecutions).not.toHaveBeenCalled();
    expect(fixture.events).not.toContainEqual(expect.objectContaining({ type: 'broker:executed-trades' }));
  });

  it('coalesces active-order reads and publishes normalized results only for the current session', async () => {
    const fixture = createFixture({
      normalizeActiveOrders: vi.fn(() => [{ id: 'order-1' }] as never)
    });

    const first = fixture.runtime.loadActiveOrders(fixture.session);
    const second = fixture.runtime.loadActiveOrders(fixture.session);

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fixture.dependencies.fetchActiveOrders).toHaveBeenCalledTimes(1);
    expect(fixture.events).toContainEqual({
      type: 'broker:active-orders',
      payload: [{ id: 'order-1' }]
    });
  });

  it('publishes no active-order response after the account session changes', async () => {
    const fixture = createFixture({
      refreshOrders: vi.fn(async (refresh) => {
        fixture.setCurrent(false);
        refresh.onSuccess([{ id: 'late-order' }] as never);
      })
    });

    await expect(fixture.runtime.loadActiveOrders(fixture.session)).resolves.toBe(false);
    expect(fixture.events).not.toContainEqual(expect.objectContaining({ type: 'broker:active-orders' }));
  });

  it('uses safe diagnostic logging for broker history failures when no logger is injected', async () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fixture = createFixture({
        fetchExecutedTrades: vi.fn(async () => {
          throw new Error('https://broker.example/?sid=private AAPL $12,345 account-private');
        }),
        logError: undefined
      });

      await expect(fixture.runtime.loadExecutedTrades(fixture.session)).resolves.toBe(false);

      expect(output).toHaveBeenCalledOnce();
      const entry = String(output.mock.calls[0][0]);
      expect(entry).toContain('"category":"broker-data"');
      expect(entry).toContain('"errorClass":"generic-error"');
      for (const secret of ['broker.example', 'sid=private', 'AAPL', '$12,345', 'account-private']) {
        expect(entry).not.toContain(secret);
      }
    } finally {
      output.mockRestore();
    }
  });

  it('injects the account stream runtime from the browser composition root', () => {
    const appSource = readAppShellSource();
    const shellSource = readFileSync(new URL('../PwaShell.tsx', import.meta.url), 'utf8');
    const entrySource = readFileSync(new URL('../main.ts', import.meta.url), 'utf8');

    expect(appSource).not.toContain("from '../app'");
    expect(appSource).toContain('startAccountStream: (sessionKey) => applicationRuntime.marketData.startFreedomAccountStream(sessionKey)');
    expect(shellSource).toContain('ApplicationRuntimeProvider runtime={applicationRuntime}');
    expect(entrySource).toContain('const applicationRuntime = createLazyApplicationRuntime(');
    expect(entrySource).toContain('render(h(PwaShell, {');
    expect(entrySource).toContain('applicationRuntime');
  });

  it('keeps App broker runtime composition on the safe diagnostic boundary', () => {
    const appSource = readAppShellSource();
    expect(appSource).toContain("logError: (_message, error) => logSafeDiagnostic('error', 'broker-data', error)");
  });

  it('reports account-info provider failures only for the current session', async () => {
    const fixture = createFixture({
      fetchAccountInfo: vi.fn(async () => { throw new Error('network error'); })
    });

    await expect(fixture.runtime.refreshAccountInfo(fixture.session)).resolves.toBe(false);
    expect(fixture.events).toContainEqual({ type: 'broker:account-info-error' });

    const stale = createFixture({
      fetchAccountInfo: vi.fn(async () => { throw new Error('network error'); })
    });
    stale.setCurrent(false);
    await expect(stale.runtime.refreshAccountInfo(stale.session)).resolves.toBe(false);
    expect(stale.events).toEqual([]);
  });
});


describe('execution-history provider refresh confirmation', () => {
  it('publishes completion only after a successful REST history read', async () => {
    const fixture = createFixture({ now: () => 1_800_000_000_123, fetchExecutedTrades: vi.fn(async () => [trade('provider-refresh')]) });
    await expect(fixture.runtime.loadExecutedTrades(fixture.session, 'background')).resolves.toBe(true);
    expect(fixture.events).toContainEqual({
      type: 'broker:executed-trades-refresh-complete',
      payload: { source: 'rest', completedAt: 1_800_000_000_123, sessionIdentity: 'admin:1' }
    });
  });
  it('does not report cached live-stream history as a new provider refresh', async () => {
    const cached = trade('cached-stream-trade');
    const fixture = createFixture();
    fixture.setSaved([cached]);
    setFreedomAccountStreamStatus(fixture.session.identity, 'connected');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'portfolio');
    markFreedomAccountStreamSnapshot(fixture.session.identity, 'orders');
    await expect(fixture.runtime.loadExecutedTrades(fixture.session, 'background')).resolves.toBe(true);
    expect(fixture.events.some((event) => event.type === 'broker:executed-trades-refresh-complete')).toBe(false);
  });
});
