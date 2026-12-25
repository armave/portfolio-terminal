import { describe, expect, it, vi } from 'vitest';
import { createCloudWorkspaceSyncRuntime } from '../cloudWorkspaceSyncRuntime';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateSyncRuntimeDependencies } from '../cloudWorkspaceSyncRuntime';

function createRuntime(overrides: Partial<CloudStateSyncRuntimeDependencies> = {}) {
  const fetchImpl = vi.fn(async () => new Response(null, {
    status: 404,
    headers: { ETag: '"0"' }
  }));
  const recordPulledRevision = vi.fn();
  const dependencies: CloudStateSyncRuntimeDependencies = {
    workerProxyUrl: 'https://portfolio.example.test',
    getActiveGatewaySecret: () => 'test-secret',
    encryptCloudPayload: async () => 'aesgcm:v2:ciphertext:nonce',
    decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
    readCloudRevision: (headers) => {
      const raw = headers?.get('ETag')?.replaceAll('"', '');
      const revision = raw === undefined ? NaN : Number(raw);
      return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
    },
    revisionCoordinator: {
      recordPulledRevision,
      setRevision: vi.fn(),
      enqueueWrite: (operation) => operation(0),
      getRevision: () => 0
    },
    processRollovers: () => false,
    loadSavedState: (fallback) => fallback,
    loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
    saveState: vi.fn(() => true),
    normalizeFreedomTrades: () => [],
    fetchImpl,
    ...overrides
  };
  return {
    runtime: createCloudWorkspaceSyncRuntime(dependencies),
    fetchImpl,
    recordPulledRevision,
    dependencies
  };
}

describe('cloud pull runtime', () => {
  it('keeps the last local snapshot and skips transport when the account session is stale', async () => {
    const state = { balance: 125, positions: { AAPL: { quantity: 2 } } };
    const loadSavedState = vi.fn((fallback: CloudStateRecord) => fallback);
    const { runtime, fetchImpl } = createRuntime({ loadSavedState });
    const reportResult = vi.fn();

    const result = await runtime.pullCloudState({
      state,
      secret: 'test-secret',
      isCurrentSession: () => false
    }, reportResult);

    expect(result).toEqual(state);
    expect(loadSavedState).toHaveBeenCalledWith(state);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(false);
  });

  it('accepts a confirmed empty cloud baseline without replacing local portfolio data', async () => {
    const state = { balance: -40, positions: { MSFT: { quantity: 1 } } };
    const loadSavedState = vi.fn((fallback) => fallback);
    const onStatusChange = vi.fn();
    const reportResult = vi.fn();
    const { runtime, fetchImpl, recordPulledRevision } = createRuntime({ loadSavedState });

    const result = await runtime.pullCloudState({ state, secret: 'test-secret', onStatusChange }, reportResult);

    expect(result).toEqual(state);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(loadSavedState).toHaveBeenCalledWith(state);
    expect(recordPulledRevision).toHaveBeenCalledWith(0);
    expect(onStatusChange).toHaveBeenCalledWith('synced');
    expect(reportResult).toHaveBeenCalledWith(true);
  });

  it('reports missing credentials without attempting a cloud request', async () => {
    const showToast = vi.fn();
    const onStatusChange = vi.fn();
    const reportResult = vi.fn();
    const { runtime, fetchImpl } = createRuntime({ getActiveGatewaySecret: () => '' });

    await runtime.pullCloudState({
      state: { balance: 0 },
      showToast,
      onStatusChange
    }, reportResult);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('Gateway Secret required to access cloud state.', 'error');
    expect(onStatusChange).toHaveBeenCalledWith('error');
    expect(reportResult).toHaveBeenCalledWith(false);
  });
});
