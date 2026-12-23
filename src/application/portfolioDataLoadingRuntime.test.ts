import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPortfolioDataLoadingRuntime } from './portfolioDataLoadingRuntime';

describe('portfolio data-loading application runtime', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('routes visibility refresh through the active page resource policy', async () => {
    vi.useFakeTimers();
    const loaders = {
      quotes: vi.fn(async () => true),
      'broker-account': vi.fn(async () => true),
      'portfolio-checkpoint': vi.fn(async () => true)
    };
    const runtime = createPortfolioDataLoadingRuntime({
      getRole: () => 'admin',
      getSessionKey: () => 'admin:account:generation-1',
      getActiveView: () => 'BALANCE',
      isVisible: () => true,
      isWorkspaceReady: () => true,
      getQuoteRefreshInterval: () => 15_000,
      loaders,
      refreshQuotes: vi.fn(),
      refreshSupplemental: vi.fn()
    });

    runtime.portfolioAutoRefresh.configure(15_000, 'admin');
    await expect(runtime.portfolioAutoRefresh.onVisibilityChange()).resolves.toBe(true);

    expect(loaders.quotes).toHaveBeenCalledWith('visibility');
    expect(loaders['broker-account']).toHaveBeenCalledWith('visibility');
    expect(loaders['portfolio-checkpoint']).toHaveBeenCalledWith('visibility');
    runtime.portfolioAutoRefresh.stop();
  });

  it('rejects an in-flight page result after the account session changes', async () => {
    vi.useFakeTimers();
    let sessionKey = 'admin:account-a:generation-1';
    let resolveQuotes: ((value: boolean) => void) | undefined;
    const loaders = {
      quotes: vi.fn(() => new Promise<boolean>((resolve) => { resolveQuotes = resolve; })),
      'broker-account': vi.fn(async () => true),
      'portfolio-checkpoint': vi.fn(async () => true)
    };
    const runtime = createPortfolioDataLoadingRuntime({
      getRole: () => 'admin',
      getSessionKey: () => sessionKey,
      getActiveView: () => 'BALANCE',
      isVisible: () => true,
      isWorkspaceReady: () => true,
      getQuoteRefreshInterval: () => 15_000,
      loaders,
      refreshQuotes: vi.fn(),
      refreshSupplemental: vi.fn()
    });

    runtime.portfolioAutoRefresh.configure(15_000, 'admin');
    const refresh = runtime.portfolioAutoRefresh.onVisibilityChange();
    await vi.waitFor(() => expect(resolveQuotes).toBeDefined());
    sessionKey = 'admin:account-b:generation-1';
    resolveQuotes?.(true);

    await expect(refresh).resolves.toBe(false);
    expect(loaders['portfolio-checkpoint']).not.toHaveBeenCalled();
    runtime.portfolioAutoRefresh.stop();
  });

  it('keeps explicit Manual Sync comprehensive instead of restricting it to the active page', async () => {
    vi.useFakeTimers();
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncHistory = vi.fn();
    const syncState = vi.fn();
    const runtime = createPortfolioDataLoadingRuntime({
      getRole: () => 'admin',
      getSessionKey: () => 'admin:account:generation-1',
      getActiveView: () => 'SETTINGS',
      isVisible: () => true,
      isWorkspaceReady: () => true,
      getQuoteRefreshInterval: () => 15_000,
      loaders: {},
      refreshQuotes,
      refreshSupplemental,
      syncHistory,
      syncState
    });

    runtime.portfolioAutoRefresh.configure(15_000, 'admin');
    await expect(runtime.portfolioAutoRefresh.refreshNow()).resolves.toBe(true);

    expect(refreshQuotes).toHaveBeenCalledTimes(1);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    expect(syncHistory).toHaveBeenCalledTimes(1);
    expect(syncState).toHaveBeenCalledTimes(1);
    runtime.portfolioAutoRefresh.stop();
  });
});
