import { describe, expect, it, vi } from 'vitest';
import { createCloudWorkspaceSyncRuntime } from '../cloudWorkspaceSyncRuntime';
import type { CloudStateSyncRuntimeDependencies } from '../cloudWorkspaceSyncRuntime';

function createRuntime(overrides: Partial<CloudStateSyncRuntimeDependencies> = {}) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { ETag: '"1"' }
  }));
  const encryptCloudPayload = vi.fn(async () => 'aesgcm:v2:ciphertext:nonce');
  const dependencies: CloudStateSyncRuntimeDependencies = {
    workerProxyUrl: 'https://portfolio.example.test',
    getActiveGatewaySecret: () => 'test-secret',
    encryptCloudPayload,
    decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
    readCloudRevision: (headers) => {
      const raw = headers?.get('ETag')?.replaceAll('"', '');
      const revision = raw === undefined ? NaN : Number(raw);
      return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
    },
    revisionCoordinator: {
      recordPulledRevision: vi.fn(),
      setRevision: vi.fn(),
      enqueueWrite: (operation) => operation(0),
      getRevision: () => 0
    },
    processRollovers: () => false,
    loadSavedState: (fallback) => fallback,
    loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
    saveState: () => true,
    normalizeFreedomTrades: () => [],
    fetchImpl,
    ...overrides
  };
  return { runtime: createCloudWorkspaceSyncRuntime(dependencies), fetchImpl, encryptCloudPayload };
}

describe('cloud push runtime', () => {
  it('fails closed when the active account has no Gateway Secret', async () => {
    const showToast = vi.fn();
    const onStatusChange = vi.fn();
    const { runtime, fetchImpl, encryptCloudPayload } = createRuntime({
      getActiveGatewaySecret: () => ''
    });

    await expect(runtime.pushCloudState({ balance: 125 }, {
      showToast,
      onStatusChange
    })).resolves.toBe(false);

    expect(encryptCloudPayload).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('Gateway Secret required to access cloud state.', 'error');
  });

  it('does not encrypt or send data once the authenticated session becomes stale', async () => {
    const { runtime, fetchImpl, encryptCloudPayload } = createRuntime();

    await expect(runtime.pushCloudState({ balance: 125 }, {
      secret: 'test-secret',
      isCurrentSession: () => false
    })).resolves.toBe(false);

    expect(encryptCloudPayload).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('marks an already accepted identical snapshot as synced without another write', async () => {
    const { runtime, fetchImpl, encryptCloudPayload } = createRuntime();
    await expect(runtime.pushCloudState({ balance: 125 }, { secret: 'test-secret' })).resolves.toBe(true);
    await expect(runtime.pushCloudState({ balance: 125 }, { secret: 'test-secret' })).resolves.toBe(true);

    expect(encryptCloudPayload).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
