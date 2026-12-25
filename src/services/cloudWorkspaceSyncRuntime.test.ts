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
