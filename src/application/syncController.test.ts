import { describe, expect, it, vi } from 'vitest';
import type { ManualPortfolioSyncResult } from './portfolio/manualPortfolioSync';
import {
  createPortfolioSyncController,
  type PortfolioSyncControllerDependencies
} from './syncController';

function createDependencies(overrides: Partial<PortfolioSyncControllerDependencies> = {}) {
  let role: 'admin' | 'guest' | null = 'admin';
  let sessionKey = 'admin:account-1:1';
  let syncStatus = { status: 'idle' };
  const dependencies: PortfolioSyncControllerDependencies = {
    getAccountRole: () => role,
    getAccountSessionKey: () => sessionKey,
    refreshQuotes: vi.fn(async () => true),
    refreshBrokerAccount: vi.fn(async () => true),
    refreshExecutedTrades: vi.fn(async () => true),
    refreshActiveOrders: vi.fn(async () => true),
    pushCloud: vi.fn(async () => true),
    syncClosedHistory: vi.fn(async () => true),
    pullGuestSnapshot: vi.fn(async () => true),
    translateText: vi.fn((message: string) => `translated:${message}`),
    showToast: vi.fn(),
    logAppMessage: vi.fn(),
    getSyncStatus: () => syncStatus,
    setSyncStatus: vi.fn((status) => { syncStatus = status; }),
    ...overrides
  };
  return {
    dependencies,
    setRole: (next: typeof role) => { role = next; },
    setSessionKey: (next: string) => { sessionKey = next; },
    getStatus: () => syncStatus
  };
}

describe('portfolio sync controller', () => {
  it('runs the complete admin sync through the existing financial operations', async () => {
    const fixture = createDependencies();
    const controller = createPortfolioSyncController(fixture.dependencies);

    const result = await controller.requestManualSync();

    expect(result).toEqual({
      role: 'admin',
      brokerAccount: true,
      executedTrades: true,
      activeOrders: true,
      quotes: true,
      cloudHistory: true,
      cloud: true,
      success: true
    });
    expect(fixture.dependencies.refreshBrokerAccount).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.refreshExecutedTrades).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.refreshActiveOrders).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.refreshQuotes).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.syncClosedHistory).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.pushCloud).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.showToast).toHaveBeenCalledWith('translated:Portfolio sync completed.', 'success');
    expect(fixture.getStatus()).toEqual({ status: 'synced', text: 'Synced' });
  });

  it('coalesces repeated requests for the same account session', async () => {
    let releaseQuotes: ((value: boolean) => void) | undefined;
    const quoteRequest = new Promise<boolean>((resolve) => { releaseQuotes = resolve; });
    const fixture = createDependencies({
      refreshQuotes: vi.fn(() => quoteRequest)
    });
    const controller = createPortfolioSyncController(fixture.dependencies);

    const first = controller.requestManualSync();
    const second = controller.requestManualSync();
    await vi.waitFor(() => expect(fixture.dependencies.refreshQuotes).toHaveBeenCalledTimes(1));

    expect(fixture.dependencies.refreshBrokerAccount).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.refreshExecutedTrades).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.refreshActiveOrders).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.refreshQuotes).toHaveBeenCalledTimes(1);
    releaseQuotes?.(true);

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(secondResult).toEqual(firstResult);
    expect(fixture.dependencies.pushCloud).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.showToast).toHaveBeenCalledTimes(1);
  });

  it('does not publish a late sync result into a different authenticated generation', async () => {
    let releaseQuotes: ((value: boolean) => void) | undefined;
    const quoteRequest = new Promise<boolean>((resolve) => { releaseQuotes = resolve; });
    const fixture = createDependencies({
      refreshQuotes: vi.fn(() => quoteRequest)
    });
    const controller = createPortfolioSyncController(fixture.dependencies);

    const request = controller.requestManualSync();
    await Promise.resolve();
    fixture.setSessionKey('admin:account-1:2');
    releaseQuotes?.(true);
    const result: ManualPortfolioSyncResult = await request;

    expect(result.success).toBe(true);
    expect(fixture.dependencies.showToast).not.toHaveBeenCalled();
    expect(fixture.getStatus()).toEqual({ status: 'syncing', text: 'Portfolio sync in progress' });
  });
});
