import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBlankPortfolioState } from '../store/portfolioDefaults';
import type { BrokerAdapter } from '../types/broker';
import type { PortfolioState } from '../types/portfolio';
import { createAdminClosedHistorySyncOperation } from './adminClosedHistorySyncOperation';

const cloudHistoryFixture = {
  brokerExecutedTrades: [],
  cashflows: [{ id: 'cashflow-fixture-1', date: '2030-06-10', type: 'Margin Fee', amount: 1, currency: 'USD', raw: {} }]
};

function createHarness() {
  const current = {
    ...createBlankPortfolioState(),
    brokerExecutedTrades: [],
    cashflows: [],
    closedTrades: [],
    transactionEvents: [],
    positions: {},
    activeTrancheTypes: {},
    activeTrancheMixes: {}
  } as PortfolioState;
  let currentSession = true;
  const session = { identity: 'admin:account', generation: 1 };
  const store = {
    getState: vi.fn(() => current),
    commitClosedHistoryFeeSync: vi.fn(() => true),
    restoreInMemorySnapshot: vi.fn(() => true)
  };
  const adapter = {
    fetchCashflows: vi.fn(async () => []),
    normalizeExecutions: vi.fn((response: unknown) => ({ data: Array.isArray(response) ? response : [] })),
    normalizeCashflows: vi.fn((response: unknown) => ({ data: Array.isArray(response) ? response : [] }))
  } as unknown as BrokerAdapter;
  const dependencies = {
    getAccountRole: vi.fn((): 'admin' | 'guest' | null => 'admin'),
    getAccountId: vi.fn(() => 'account'),
    sessionGuard: { capture: vi.fn(() => session), isCurrent: vi.fn(() => currentSession) },
    brokerAdapter: adapter,
    pullCloudHistory: vi.fn(async () => null as { brokerExecutedTrades: unknown[]; cashflows: unknown[] } | null),
    pushCloudHistory: vi.fn(async () => true),
    clearFreedomCashflowCache: vi.fn(),
    loadSavedHistory: vi.fn(() => ({ brokerExecutedTrades: [], cashflows: [] })),
    saveSavedHistory: vi.fn(async () => true),
    savePortfolioStateSnapshot: vi.fn(() => true),
    hasFreedomCashflowHistoryBaseline: vi.fn(() => true),
    markFreedomCashflowHistoryBaseline: vi.fn(() => true),
    getFreedomCashflowTradeCheckpoint: vi.fn(() => 'no-trades'),
    markFreedomCashflowTradeCheckpoint: vi.fn(() => true),
    store,
    onStateUpdated: vi.fn(),
    onEncryptionMigrationFailure: vi.fn(),
    logAppMessage: vi.fn(),
    logSafeDiagnostic: vi.fn()
  };
  return { dependencies, adapter, store, setSessionCurrent(value: boolean) { currentSession = value; } };
}

describe('administrator Closed History sync operation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does not read or persist history without an authenticated admin session', async () => {
    const h = createHarness();
    h.dependencies.getAccountRole.mockReturnValue('guest');
    const perform = createAdminClosedHistorySyncOperation(h.dependencies);
    await expect(perform('refresh', 'scheduler')).resolves.toBe(false);
    expect(h.dependencies.pullCloudHistory).not.toHaveBeenCalled();
    expect(h.dependencies.savePortfolioStateSnapshot).not.toHaveBeenCalled();
  });

  it('discards the result when the captured account session becomes stale during the cloud read', async () => {
    const h = createHarness();
    h.dependencies.pullCloudHistory.mockImplementation(async () => {
      h.setSessionCurrent(false);
      return cloudHistoryFixture;
    });
    const perform = createAdminClosedHistorySyncOperation(h.dependencies);
    await expect(perform('refresh', 'scheduler')).resolves.toBe(false);
    expect(h.dependencies.savePortfolioStateSnapshot).not.toHaveBeenCalled();
    expect(h.dependencies.saveSavedHistory).not.toHaveBeenCalled();
    expect(h.store.commitClosedHistoryFeeSync).not.toHaveBeenCalled();
  });

  it('recalculates from accepted cached inputs without requesting another cashflow fetch', async () => {
    const h = createHarness();
    const perform = createAdminClosedHistorySyncOperation(h.dependencies);
    await expect(perform('recalculate', 'trades-desk')).resolves.toBe(true);
    expect(h.adapter.fetchCashflows).not.toHaveBeenCalled();
    expect(h.dependencies.clearFreedomCashflowCache).not.toHaveBeenCalled();
    expect(h.dependencies.savePortfolioStateSnapshot).toHaveBeenCalledTimes(1);
    expect(h.dependencies.saveSavedHistory).toHaveBeenCalledTimes(1);
    expect(h.dependencies.onStateUpdated).toHaveBeenCalledTimes(1);
    expect(h.dependencies.pushCloudHistory).not.toHaveBeenCalled();
  });

  it('rolls back the in-memory snapshot and skips cloud history writes when portfolio persistence fails', async () => {
    const h = createHarness();
    h.dependencies.pullCloudHistory.mockResolvedValue(cloudHistoryFixture);
    h.dependencies.savePortfolioStateSnapshot.mockReturnValue(false);
    const perform = createAdminClosedHistorySyncOperation(h.dependencies);
    await expect(perform('recalculate', 'trades-desk')).resolves.toBe(false);
    expect(h.store.commitClosedHistoryFeeSync).toHaveBeenCalledTimes(1);
    expect(h.store.restoreInMemorySnapshot).toHaveBeenCalledTimes(1);
    expect(h.dependencies.onStateUpdated).toHaveBeenCalledTimes(1);
    expect(h.dependencies.saveSavedHistory).not.toHaveBeenCalled();
    expect(h.dependencies.pushCloudHistory).not.toHaveBeenCalled();
  });

  it('does not checkpoint cashflows when the atomic PortfolioStore commit rejects', async () => {
    const h = createHarness();
    h.dependencies.pullCloudHistory.mockResolvedValue(cloudHistoryFixture);
    h.store.commitClosedHistoryFeeSync.mockReturnValue(false);
    const perform = createAdminClosedHistorySyncOperation(h.dependencies);
    await expect(perform('recalculate', 'trades-desk')).resolves.toBe(false);
    expect(h.store.commitClosedHistoryFeeSync).toHaveBeenCalledTimes(1);
    expect(h.dependencies.savePortfolioStateSnapshot).not.toHaveBeenCalled();
    expect(h.dependencies.saveSavedHistory).not.toHaveBeenCalled();
    expect(h.dependencies.pushCloudHistory).not.toHaveBeenCalled();
  });
});
