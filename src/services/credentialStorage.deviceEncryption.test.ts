import { describe, expect, it } from 'vitest';
import { decryptDeviceLocalPayload, encryptDeviceLocalPayload } from './credentialStorage';

const secureStorageAvailable = typeof indexedDB !== 'undefined' && Boolean(globalThis.crypto?.subtle);

describe('device-local encryption', () => {
  it.skipIf(!secureStorageAvailable)('encrypts cache plaintext and authenticates its account/record context', async () => {
    const plaintext = JSON.stringify({ symbol: 'AAPL', points: [{ timestamp: 1_800_000_000_000, price: 100 }] });
    const context = 'market-history-archive-v1:test-account-a';
    const [encrypted, concurrentEncrypted] = await Promise.all([
      encryptDeviceLocalPayload(plaintext, context),
      encryptDeviceLocalPayload(plaintext, context)
    ]);

    expect(encrypted).not.toContain('AAPL');
    expect(concurrentEncrypted).not.toContain('AAPL');
    expect(encrypted).not.toContain('1800000000000');
    await expect(decryptDeviceLocalPayload(encrypted, context)).resolves.toBe(plaintext);
    await expect(decryptDeviceLocalPayload(concurrentEncrypted, context)).resolves.toBe(plaintext);
    await expect(decryptDeviceLocalPayload(encrypted, 'market-history-archive-v1:test-account-b'))
      .rejects.toThrow('could not be authenticated');
  });
});
