import { describe, expect, it } from 'vitest';
import { createCloudSnapshotCache } from './snapshotCache';
import type { CloudStateSyncRuntimeDependencies } from '../cloudWorkspaceSyncRuntime';
import type { CloudSyncTransport } from './transport';

function createFixture(scope = 'account/a') {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }
  };
  const dependencies = {
    getSnapshotCacheScope: () => scope,
    digestCloudSnapshot: async (value: string) => value === 'credential-a'
      ? 'a'.repeat(64)
      : value === 'credential-b'
        ? 'c'.repeat(64)
        : 'b'.repeat(64)
  } as unknown as CloudStateSyncRuntimeDependencies;
  const transport = { getLocalStorage: () => storage } as unknown as CloudSyncTransport;
  return { values, storage, cache: createCloudSnapshotCache(dependencies, transport) };
}

describe('accepted cloud snapshot cache', () => {
  it('persists only accepted revisions and never replaces a newer cached revision', async () => {
    const { values, cache } = createFixture();
    await cache.persistAcceptedCloudSnapshotCache(12, { balance: 500 }, 'credential-a', () => true);
    await cache.persistAcceptedCloudSnapshotCache(10, { balance: 400 }, 'credential-a', () => true);

    const key = 'portfolio_cloud_snapshot_cache_v1::account%2Fa';
    const record = JSON.parse(values.get(key) ?? 'null') as { revision: number; fingerprint: string };
    expect(record.revision).toBe(12);
    expect(record.fingerprint).toBe('b'.repeat(64));
    await expect(cache.readAcceptedCloudSnapshotCache('credential-a')).resolves.toMatchObject({
      version: 1,
      revision: 12,
      credentialFingerprint: 'a'.repeat(64)
    });
  });

  it('rejects cache metadata for another credential and malformed or invalid revisions', async () => {
    const { values, cache } = createFixture();
    await cache.persistAcceptedCloudSnapshotCache(3, { balance: 100 }, 'credential-a', () => true);

    await expect(cache.readAcceptedCloudSnapshotCache('credential-b')).resolves.toBeNull();
    values.set('portfolio_cloud_snapshot_cache_v1::account%2Fa', JSON.stringify({
      version: 1,
      revision: -1,
      fingerprint: 'b'.repeat(64),
      credentialFingerprint: 'a'.repeat(64)
    }));
    await expect(cache.readAcceptedCloudSnapshotCache('credential-a')).resolves.toBeNull();
    values.set('portfolio_cloud_snapshot_cache_v1::account%2Fa', '{');
    await expect(cache.readAcceptedCloudSnapshotCache('credential-a')).resolves.toBeNull();
  });

  it('does not persist after the authenticated session becomes stale', async () => {
    const { values, cache } = createFixture();
    await cache.persistAcceptedCloudSnapshotCache(8, { balance: 100 }, 'credential-a', () => false);
    expect(values.size).toBe(0);
  });

  it('does not create a persisted cache when no account scope is supplied', async () => {
    const { values, cache } = createFixture('');
    await cache.persistAcceptedCloudSnapshotCache(8, { balance: 100 }, 'credential-a', () => true);
    expect(values.size).toBe(0);
    await expect(cache.readAcceptedCloudSnapshotCache('credential-a')).resolves.toBeNull();
  });

  it('treats a failed account-scope lookup and digest provider as an unavailable optional cache', async () => {
    const dependencies = {
      getSnapshotCacheScope: () => { throw new Error('storage scope unavailable'); },
      digestCloudSnapshot: async () => { throw new Error('digest unavailable'); }
    } as unknown as CloudStateSyncRuntimeDependencies;
    const transport = {
      getLocalStorage: () => null
    } as unknown as CloudSyncTransport;
    const cache = createCloudSnapshotCache(dependencies, transport);

    await expect(cache.readAcceptedCloudSnapshotCache('credential-a')).resolves.toBeNull();
    await expect(cache.persistAcceptedCloudSnapshotCache(
      9,
      { balance: 100 },
      'credential-a',
      () => true
    )).resolves.toBeUndefined();
  });

});
