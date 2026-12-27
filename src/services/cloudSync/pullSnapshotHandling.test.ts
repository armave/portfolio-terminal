import { describe, expect, it, vi } from 'vitest';
import { createCloudWorkspaceSyncState } from './sharedState';
import { handleMissingCloudStateResponse, shouldTryUnchangedStartupSnapshot, tryUnchangedStartupSnapshot } from './pullSnapshotHandling';

describe('cloud pull snapshot routing', () => {
  it('only enters the asynchronous startup probe for the exact configured fast path', () => {
    const sharedState = createCloudWorkspaceSyncState();
    const handlers = {
      state: { balance: 10 },
      skipUnchangedSnapshotOnStartup: true,
      cloudAuthoritative: true
    };
    expect(shouldTryUnchangedStartupSnapshot({
      handlers, currentSecret: 'secret', sharedState
    })).toBe(true);
    expect(shouldTryUnchangedStartupSnapshot({
      handlers: { ...handlers, cloudAuthoritative: false },
      currentSecret: 'secret', sharedState
    })).toBe(false);
    sharedState.cloudStateConflictSecret = 'secret';
    expect(shouldTryUnchangedStartupSnapshot({
      handlers, currentSecret: 'secret', sharedState
    })).toBe(false);
  });

  it('does not read the snapshot cache outside the startup fast path', async () => {
    const readAcceptedCloudSnapshotCache = vi.fn(async () => null);
    const result = await tryUnchangedStartupSnapshot({
      handlers: { state: { balance: 10 } }, currentSecret: 'secret',
      sharedState: createCloudWorkspaceSyncState(),
      snapshotCache: { readAcceptedCloudSnapshotCache, digestCloudSnapshot: async () => null },
      transport: {
        fetchWithSnapshotProbeTimeout: async () => new Response(null),
        apiUrl: (path) => path, authHeaders: () => ({}), readCloudRevision: () => null
      },
      revisionCoordinator: { recordPulledRevision: vi.fn() },
      prepareCloudStateSnapshotForSync: (value) => value && typeof value === 'object' ? { ...value } : {},
      isCurrentSession: () => true, notifySnapshotApplied: vi.fn()
    });
    expect(result).toEqual({ status: 'continue' });
    expect(readAcceptedCloudSnapshotCache).not.toHaveBeenCalled();
  });

  it('rejects startup cache reuse after an account switch', async () => {
    const result = await tryUnchangedStartupSnapshot({
      handlers: { state: { balance: 10 }, skipUnchangedSnapshotOnStartup: true, cloudAuthoritative: true },
      currentSecret: 'secret', sharedState: createCloudWorkspaceSyncState(),
      snapshotCache: {
        readAcceptedCloudSnapshotCache: async () => ({
          version: 1, revision: 1, fingerprint: 'a'.repeat(64), credentialFingerprint: 'b'.repeat(64)
        }),
        digestCloudSnapshot: async () => null
      },
      transport: {
        fetchWithSnapshotProbeTimeout: async () => new Response(null),
        apiUrl: (path) => path, authHeaders: () => ({}), readCloudRevision: () => null
      },
      revisionCoordinator: { recordPulledRevision: vi.fn() },
      prepareCloudStateSnapshotForSync: (value) => value && typeof value === 'object' ? { ...value } : {},
      isCurrentSession: () => false, notifySnapshotApplied: vi.fn()
    });
    expect(result).toEqual({ status: 'stale' });
  });

  it('accepts an empty cloud baseline without replacing local data', () => {
    const sharedState = createCloudWorkspaceSyncState();
    const status = vi.fn();
    const result = handleMissingCloudStateResponse({
      currentSecret: 'secret', state: { balance: 50 }, pulledRevision: 0, handlers: { onStatusChange: status },
      sharedState,
      revisionCoordinator: { recordPulledRevision: vi.fn(), getRevision: () => 0 },
      persistAcceptedCloudSnapshotCache: async () => { }, isCurrentSession: () => true,
      loadSavedState: (fallback) => fallback, notifySnapshotApplied: vi.fn(),
      showToast: vi.fn(), logAppMessage: vi.fn()
    });
    expect(result).toEqual({ balance: 50 });
    expect(sharedState.cloudStateBaseSnapshots.get('secret')).toEqual({});
    expect(status).toHaveBeenCalledWith('synced');
  });

  it('marks a missing previously populated remote record as a conflict', () => {
    const sharedState = createCloudWorkspaceSyncState();
    sharedState.cloudStateBaseSnapshots.set('secret', { balance: 100 });
    const reportResult = vi.fn();
    const result = handleMissingCloudStateResponse({
      currentSecret: 'secret', state: { balance: 50 }, pulledRevision: null, handlers: {}, sharedState,
      revisionCoordinator: { recordPulledRevision: vi.fn(), getRevision: () => 3 },
      persistAcceptedCloudSnapshotCache: async () => { }, isCurrentSession: () => true,
      loadSavedState: (fallback) => fallback, notifySnapshotApplied: vi.fn(),
      reportResult, showToast: vi.fn(), logAppMessage: vi.fn()
    });
    expect(result).toEqual({ balance: 50 });
    expect(sharedState.cloudStateConflictSecret).toBe('secret');
    expect(reportResult).toHaveBeenCalledWith(false);
  });
});
