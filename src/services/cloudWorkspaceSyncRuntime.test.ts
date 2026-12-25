import { describe, expect, it, vi } from 'vitest';
import { createCloudWorkspaceSyncRuntime } from './cloudWorkspaceSyncRuntime';

describe('cloud workspace sync runtime extraction', () => {
  it('keeps encrypted workspace writes conditional on the accepted cloud revision', async () => {
    const requests: Array<{ init: RequestInit; path: string }> = [];
    const encrypted: string[] = [];
    const setRevision = vi.fn();
    const runtime = createCloudWorkspaceSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async (plaintext) => {
        encrypted.push(plaintext);
        return 'aesgcm:v2:ciphertext:nonce';
      },
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const value = headers?.get('ETag')?.replaceAll('"', '');
        const revision = value === undefined ? NaN : Number(value);
        return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
      },
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision,
        enqueueWrite: (operation) => operation(5)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async (input, init) => {
        requests.push({
          path: new URL(input instanceof Request ? input.url : String(input)).pathname,
          init: init ?? {}
        });
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { ETag: '"6"' }
        });
      }
    });

    await expect(runtime.pushCloudState({ balance: 123 }, { secret: 'test-secret' })).resolves.toBe(true);
    expect(JSON.parse(encrypted[0])).toMatchObject({ balance: 123 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe('/api/state');
    expect(new Headers(requests[0]?.init.headers).get('If-Match')).toBe('"5"');
    expect(setRevision).toHaveBeenCalledWith(6);
  });
});


describe('cloud workspace pull runtime', () => {
  it('applies a decrypted snapshot before accepting its cloud revision', async () => {
    const recordPulledRevision = vi.fn();
    const saveState = vi.fn(() => true);
    const onSnapshotApplied = vi.fn();
    const runtime = createCloudWorkspaceSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:ciphertext:nonce',
      decryptCloudPayload: async () => ({
        plaintext: JSON.stringify({ balance: 250 }),
        legacy: false
      }),
      readCloudRevision: (headers) => {
        const value = headers?.get('ETag')?.replaceAll('"', '');
        const revision = value === undefined ? NaN : Number(value);
        return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
      },
      revisionCoordinator: {
        recordPulledRevision,
        setRevision: vi.fn(),
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState,
      normalizeFreedomTrades: () => [],
      now: () => 1_000,
      fetchImpl: async () => new Response(JSON.stringify({
        encryptedPayload: 'aesgcm:v2:remote'
      }), {
        status: 200,
        headers: { ETag: '"6"' }
      })
    });

    const result = await runtime.pullCloudState({ secret: 'test-secret', onSnapshotApplied });

    expect(saveState).toHaveBeenCalledWith(expect.objectContaining({
      balance: 250,
      lastRolloverTimestamp: 1_000
    }));
    expect(recordPulledRevision).toHaveBeenCalledWith(6);
    expect(onSnapshotApplied).toHaveBeenCalledTimes(1);
    expect(result.balance).toBe(250);
  });

  it('does not send an encrypted write after its account session becomes stale', async () => {
    let sessionCurrent = true;
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    const runtime = createCloudWorkspaceSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => {
        sessionCurrent = false;
        return 'aesgcm:v2:ciphertext:nonce';
      },
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: () => 0,
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl
    });

    await expect(runtime.pushCloudState(
      { balance: 123 },
      { secret: 'test-secret', isCurrentSession: () => sessionCurrent }
    )).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
