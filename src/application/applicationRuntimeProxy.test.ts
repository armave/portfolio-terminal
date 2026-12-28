import { describe, expect, it, vi } from 'vitest';
import type { ApplicationRuntime } from './applicationRuntime';
import { createLazyApplicationRuntime } from './applicationRuntimeProxy';

function createRuntime(): ApplicationRuntime {
  return {
    auth: {
      getCurrentUser: () => null,
      setCurrentUser: vi.fn(),
      subscribe: vi.fn(() => () => undefined),
      publishCurrentUser: vi.fn(async () => null),
      requireAdmin: vi.fn(async () => true),
      saveGatewaySecret: vi.fn(async () => true),
      logout: vi.fn(async () => undefined),
      startGuestPreview: vi.fn(async () => undefined),
      returnToAdminPreview: vi.fn(async () => undefined),
      continueOffline: vi.fn(async () => undefined),
      retryStartup: vi.fn(async () => undefined),
      repairBrowserCache: vi.fn(async () => undefined)
    },
    sync: {
      requestManualSync: vi.fn(async () => ({ role: 'admin' as const, quotes: true, success: true })),
      requestPageData: vi.fn(async () => true),
      pushCloudState: vi.fn(async () => true),
      syncCloudState: vi.fn(async () => true),
      savePortfolioSettings: vi.fn(async () => true),
      resetPortfolioSettings: vi.fn(async () => true),
      saveBrokerRules: vi.fn(async () => true),
      resetBrokerRules: vi.fn(async () => true),
      saveApiKeys: vi.fn(async () => true),
      changeRefreshInterval: vi.fn(async () => 30000),
      exportBackup: vi.fn(async () => undefined),
      resetWorkspace: vi.fn(async () => undefined),
      importBackup: vi.fn(async () => undefined)
    },
    marketData: {
      refreshLivePrices: vi.fn(async () => undefined),
      startFreedomAccountStream: vi.fn(async () => true),
      syncBrokerNetAssetsHistory: vi.fn(async () => undefined),
      getNetAssetsBackfillStatus: () => ({ syncing: false, remainingCount: 0 }),
      subscribeNetAssetsBackfillStatus: vi.fn(() => () => undefined),
      onNetAssetsPeriodChanged: vi.fn(),
      setQuoteRefreshInterval: vi.fn(async () => 30000),
      refreshNow: vi.fn(async () => undefined),
      loadMarketHistory: vi.fn(async () => ({
        points: [], observedAt: null, freshness: 'unknown' as const,
        session: 'UNKNOWN' as const, delayClass: 'unknown' as const,
        quality: 'unavailable' as const, issues: []
      }))
    },
    navigation: {
      navigate: vi.fn(async (view: string) => view),
      resolveShortcut: vi.fn(() => 'CLOSED_HISTORY'),
      getActiveView: () => 'BALANCE',
      scrollWorkspace: vi.fn()
    }
  };
}

describe('lazy application runtime proxy', () => {
  it('loads the composition root once and delegates typed commands', async () => {
    const runtime = createRuntime();
    const load = vi.fn(async () => runtime);
    const proxy = createLazyApplicationRuntime(load);

    await expect(proxy.navigation.navigate('AAPL')).resolves.toBe('AAPL');
    expect(proxy.navigation.resolveShortcut('activity')).toBe('CLOSED_HISTORY');
    expect(runtime.navigation.resolveShortcut).toHaveBeenCalledWith('activity');
    await expect(proxy.sync.requestPageData('BALANCE', 'navigation')).resolves.toBe(true);
    await expect(proxy.auth.saveGatewaySecret('secret')).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(runtime.navigation.navigate).toHaveBeenCalledWith('AAPL');
    expect(runtime.sync.requestPageData).toHaveBeenCalledWith('BALANCE', 'navigation', undefined);
  });

  it('does not attach auth subscribers after their component has unmounted', async () => {
    let finishLoad: ((value: ApplicationRuntime) => void) | undefined;
    const loading = new Promise<ApplicationRuntime>((resolve) => { finishLoad = resolve; });
    const runtime = createRuntime();
    const proxy = createLazyApplicationRuntime(() => loading);
    const listener = vi.fn();
    const unsubscribe = proxy.auth.subscribe(listener);

    unsubscribe();
    finishLoad?.(runtime);
    await Promise.resolve();
    await Promise.resolve();

    expect(runtime.auth.subscribe).not.toHaveBeenCalled();
  });
});
