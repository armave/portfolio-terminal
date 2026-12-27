import { describe, expect, it, vi } from 'vitest';
import { hydrateCloudStatePayload, verifyEncryptedCloudRecord } from './pullPayloadHydration';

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
});
