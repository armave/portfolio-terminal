import { describe, expect, it, vi } from 'vitest';
import { fetchCloudStateResponse, hydrateCloudStatePayload, verifyEncryptedCloudRecord } from './pullPayloadHydration';

describe('cloud pull payload hydration', () => {
  it('separates the exact remote snapshot from local defaults', async () => {
    const result = await hydrateCloudStatePayload({
      responseBody: { balance: 10, marginBalance: 500 }, secret: 'secret',
      decryptionKeyPreparation: null, isCurrentSession: () => true,
      decryptCloudPayload: async () => ({ plaintext: '{}', legacy: false }), now: () => 1234
    });
    expect(result.status).toBe('hydrated');
    if (result.status !== 'hydrated') return;
    expect(result.state.lastRolloverTimestamp).toBe(1234);
    expect(result.state).not.toHaveProperty('marginBalance');
    expect(result.fetchedRemoteSnapshot).not.toHaveProperty('lastRolloverTimestamp');
    expect(result.requiresEncryptionUpgrade).toBe(true);
  });

  it('returns stale after the session switches during decryption', async () => {
    const result = await hydrateCloudStatePayload({
      responseBody: { encryptedPayload: 'ciphertext' }, secret: 'secret',
      decryptionKeyPreparation: null, isCurrentSession: () => false,
      decryptCloudPayload: async () => ({ plaintext: '{"balance":10}', legacy: false }), now: () => 1
    });
    expect(result).toEqual({ status: 'stale' });
  });

  it('rejects malformed plaintext through the established error contract', async () => {
    await expect(hydrateCloudStatePayload({
      responseBody: { encryptedPayload: 'ciphertext' }, secret: 'secret',
      decryptionKeyPreparation: null, isCurrentSession: () => true,
      decryptCloudPayload: async () => ({ plaintext: '{', legacy: false }), now: () => 1
    })).rejects.toThrow('Failed to decrypt cloud state: Invalid JSON in decrypted state:');
  });

  it('verifies AES-GCM v2 read-back and validates the decrypted record', async () => {
    const validate = vi.fn();
    const verified = await verifyEncryptedCloudRecord({
      path: '/api/state', secret: 'secret', isCurrentSession: () => true, previousRevision: 1,
      transport: {
        fetchWithTimeout: async () => new Response(JSON.stringify({
          encryptedPayload: 'aesgcm:v2:ciphertext:nonce'
        }), { status: 200, headers: { ETag: '"2"' } }),
        apiUrl: (path) => 'https://example.test' + path, authHeaders: () => ({})
      },
      readCloudRevision: (headers) => Number(headers?.get('ETag')?.replaceAll('"', '')),
      decryptCloudPayload: async () => ({ plaintext: '{"balance":10}', legacy: false }),
      validate
    });
    expect(verified).toBe(true);
    expect(validate).toHaveBeenCalledWith({ balance: 10 });
  });

  it('starts decryption-key preparation before fetching and retains its failure result', async () => {
    const fetchWithTimeout = vi.fn(async () => new Response(JSON.stringify({ balance: 10 }), { status: 200 }));
    const result = await fetchCloudStateResponse({
      handlers: {}, secret: 'secret', isCurrentSession: () => true,
      prepareCloudDecryptionKey: async () => { throw new Error('key unavailable'); },
      transport: {
        fetchWithTimeout, apiUrl: (path) => 'https://example.test' + path, authHeaders: () => ({})
      }
    });
    expect(result.status).toBe('fetched');
    if (result.status !== 'fetched') return;
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    await expect(result.decryptionKeyPreparation).resolves.toMatchObject({ ok: false });
  });

  it('does not start a cloud request after the session is already stale', async () => {
    const fetchWithTimeout = vi.fn(async () => new Response(null, { status: 200 }));
    const result = await fetchCloudStateResponse({
      handlers: {}, secret: 'secret', isCurrentSession: () => false,
      prepareCloudDecryptionKey: vi.fn(async () => { }),
      transport: {
        fetchWithTimeout, apiUrl: (path) => 'https://example.test' + path, authHeaders: () => ({})
      }
    });
    expect(result).toEqual({ status: 'stale' });
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('rejects verification when the saved revision did not advance', async () => {
    const decryptCloudPayload = vi.fn(async () => ({ plaintext: '{"balance":10}', legacy: false }));
    await expect(verifyEncryptedCloudRecord({
      path: '/api/state', secret: 'secret', isCurrentSession: () => true, previousRevision: 4,
      transport: {
        fetchWithTimeout: async () => new Response(JSON.stringify({
          encryptedPayload: 'aesgcm:v2:ciphertext:nonce'
        }), { status: 200, headers: { ETag: '"4"' } }),
        apiUrl: (path) => 'https://example.test' + path, authHeaders: () => ({})
      },
      readCloudRevision: (headers) => Number(headers?.get('ETag')?.replaceAll('"', '')),
      decryptCloudPayload, validate: vi.fn()
    })).rejects.toThrow('did not observe a newer record revision');
    expect(decryptCloudPayload).not.toHaveBeenCalled();
  });
});
