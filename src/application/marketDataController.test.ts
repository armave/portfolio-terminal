import { describe, expect, it, vi } from 'vitest';
import type { FreedomAccountStreamRuntime } from '../services/freedomAccountStreamRuntime';
import type { FreedomQuoteStreamRuntime } from '../services/freedomQuoteStreamRuntime';
import {
  createMarketDataController,
  createMarketDataStatusStore,
  createTradeNetStreamController
} from './marketDataController';

describe('market data controller', () => {
  it('publishes the current broker-history status and notifies subscribers', () => {
    const status = createMarketDataStatusStore();
    const listener = vi.fn();
    const unsubscribe = status.subscribe(listener);

    status.setStatus({ syncing: true, remainingCount: 12 });
    status.setStatus({ syncing: true, remainingCount: 12 });
    status.setStatus({ syncing: false, remainingCount: 0 });

    expect(listener.mock.calls.map(([value]) => value)).toEqual([
      { syncing: false, remainingCount: 0 },
      { syncing: true, remainingCount: 12 },
      { syncing: false, remainingCount: 0 }
    ]);
    unsubscribe();
    status.setStatus({ syncing: true, remainingCount: 1 });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('delegates broker stream, history, period, and refresh operations without owning their data', async () => {
    const status = createMarketDataStatusStore();
    const operations = {
      refreshLivePrices: vi.fn(async () => true),
      startFreedomAccountStream: vi.fn(async () => true),
      syncBrokerNetAssetsHistory: vi.fn(async () => true),
      onNetAssetsPeriodChanged: vi.fn(),
      setQuoteRefreshInterval: vi.fn((interval: string) => Number(interval)),
      refreshNow: vi.fn(async () => true)
    };
    const controller = createMarketDataController({ ...operations, status });

    await expect(controller.refreshLivePrices(true)).resolves.toBe(true);
    await expect(controller.startFreedomAccountStream('session-1')).resolves.toBe(true);
    await expect(controller.syncBrokerNetAssetsHistory()).resolves.toBe(true);
    await expect(controller.setQuoteRefreshInterval('30000')).resolves.toBe(30000);
    await expect(controller.refreshNow()).resolves.toBe(true);
    controller.onNetAssetsPeriodChanged({ period: 'month' });

    expect(operations.refreshLivePrices).toHaveBeenCalledWith(true);
    expect(operations.startFreedomAccountStream).toHaveBeenCalledWith('session-1');
    expect(operations.syncBrokerNetAssetsHistory).toHaveBeenCalledTimes(1);
    expect(operations.onNetAssetsPeriodChanged).toHaveBeenCalledWith({ period: 'month' });
    expect(operations.setQuoteRefreshInterval).toHaveBeenCalledWith('30000');
    expect(operations.refreshNow).toHaveBeenCalledTimes(1);
  });

  it('starts account streams only for the current administrator session', async () => {
    let isAdmin = true;
    let currentSessionKey = 'admin:account-1';
    const accountRuntime: FreedomAccountStreamRuntime = {
      start: vi.fn(async () => true),
      stop: vi.fn(),
      isConnected: () => true
    };
    const loadAccountStreamRuntime = vi.fn(async () => accountRuntime);
    const controller = createTradeNetStreamController({
      getCurrentSessionKey: () => currentSessionKey,
      isAdmin: () => isAdmin,
      createAccountTicket: vi.fn(async () => ({ ticket: 'account-ticket' })),
      buildAccountSocketUrl: (ticket) => ticket,
      loadSavedBrokerExecutions: () => [],
      getCurrentBrokerExecutions: () => [],
      createQuoteTicket: vi.fn(async () => ({ ticket: 'quote-ticket' })),
      buildQuoteSocketUrl: (ticket) => ticket,
      nextRequestSequence: () => 1,
      recordQuote: () => true,
      renderAfterUpdate: vi.fn(),
      logAppMessage: vi.fn(),
      logStreamWarning: vi.fn(),
      showBlockedNotice: vi.fn(),
      loadAccountStreamRuntime
    });

    await expect(controller.startAccountStreamForSession('admin:other-account')).resolves.toBe(false);
    expect(loadAccountStreamRuntime).not.toHaveBeenCalled();
    await expect(controller.startAccountStreamForSession('admin:account-1')).resolves.toBe(true);
    expect(accountRuntime.start).toHaveBeenCalledWith('admin:account-1');

    currentSessionKey = 'admin:account-2';
    await expect(controller.startAccountStreamForSession('admin:account-1')).resolves.toBe(false);
    isAdmin = false;
    await expect(controller.startAccountStreamForSession('admin:account-2')).resolves.toBe(false);
  });

  it('stops a quote stream rather than starting it for a stale account session', async () => {
    let currentSessionKey = 'admin:account-2';
    const quoteRuntime: FreedomQuoteStreamRuntime = {
      start: vi.fn(async () => true),
      stop: vi.fn(),
      isConnected: () => false,
      isSocketOpen: () => false,
      isSubscribed: () => false,
      isForSession: () => false
    };
    const controller = createTradeNetStreamController({
      getCurrentSessionKey: () => currentSessionKey,
      isAdmin: () => true,
      createAccountTicket: async () => ({ ticket: 'account-ticket' }),
      buildAccountSocketUrl: (ticket) => ticket,
      loadSavedBrokerExecutions: () => [],
      getCurrentBrokerExecutions: () => [],
      createQuoteTicket: async () => ({ ticket: 'quote-ticket' }),
      buildQuoteSocketUrl: (ticket) => ticket,
      nextRequestSequence: () => 1,
      recordQuote: () => true,
      renderAfterUpdate: vi.fn(),
      logAppMessage: vi.fn(),
      logStreamWarning: vi.fn(),
      showBlockedNotice: vi.fn(),
      loadQuoteStreamRuntime: async () => quoteRuntime
    });

    await expect(controller.startQuoteStream(['AAPL'], 'admin:account-1')).resolves.toBe(true);
    expect(quoteRuntime.stop).toHaveBeenCalledOnce();
    expect(quoteRuntime.start).not.toHaveBeenCalled();

    currentSessionKey = 'admin:account-2';
    await expect(controller.startQuoteStream(['AAPL'], 'admin:account-2')).resolves.toBe(false);
    expect(quoteRuntime.start).toHaveBeenCalledWith(['AAPL'], 'admin:account-2');
  });
});
