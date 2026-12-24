import { describe, expect, it, vi } from 'vitest';
import {
  createMarketDataController,
  createMarketDataStatusStore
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
});
