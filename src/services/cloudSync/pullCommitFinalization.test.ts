import { describe, expect, it, vi } from 'vitest';
import { createCloudWorkspaceSyncState } from './sharedState';
import { finalizeSuccessfulCloudPull } from './pullCommitFinalization';

describe('cloud pull commit finalization', () => {
  it('accepts the revision and notifies readiness after local commit', async () => {
    const sharedState = createCloudWorkspaceSyncState();
    const status = vi.fn();
    const report = vi.fn();
    const recordPulledRevision = vi.fn();
    const notify = vi.fn();
    const result = await finalizeSuccessfulCloudPull({
      currentSecret: 'secret', stateToPersist: { balance: 100 }, remoteSnapshot: { balance: 100 },
      fetchedRemoteSnapshot: { balance: 100 }, pulledRevision: 4, diagnosticHttpStatus: 200,
      requiresEncryptionUpgrade: false, mergedLocalData: false, historyMigrationDeferred: false,
      wasUpdated: false, preservedLocalChanges: false, handlers: { onStatusChange: status },
      sharedState, revisionCoordinator: { recordPulledRevision },
      persistAcceptedCloudSnapshotCache: async () => { }, isCurrentSession: () => true, notifySnapshotApplied: notify,
      pushCloudState: async () => true, verifyEncryptedCloudRecord: async () => true,
      showToast: vi.fn(), logAppMessage: vi.fn(), reportResult: report
    });
    expect(result).toBe(true);
    expect(recordPulledRevision).toHaveBeenCalledWith(4);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith('synced');
    expect(report).toHaveBeenCalledWith(true);
  });

  it('does not rewrite cloud state when cloud writes are disabled', async () => {
    const sharedState = createCloudWorkspaceSyncState();
    const pushCloudState = vi.fn(async () => true);
    const verifyEncryptedCloudRecord = vi.fn(async () => true);
    const persistCache = vi.fn(async () => { });
    const preserved = vi.fn();
    const result = await finalizeSuccessfulCloudPull({
      currentSecret: 'secret', stateToPersist: { balance: 25 }, remoteSnapshot: { balance: 25 },
      fetchedRemoteSnapshot: { balance: 25 }, pulledRevision: 4, diagnosticHttpStatus: 200,
      requiresEncryptionUpgrade: true, mergedLocalData: false, historyMigrationDeferred: false,
      wasUpdated: true, preservedLocalChanges: true,
      handlers: { allowCloudWrites: false, onLocalChangesPreserved: preserved },
      sharedState, revisionCoordinator: { recordPulledRevision: vi.fn() },
      persistAcceptedCloudSnapshotCache: persistCache, isCurrentSession: () => true,
      notifySnapshotApplied: vi.fn(), pushCloudState, verifyEncryptedCloudRecord,
      showToast: vi.fn(), logAppMessage: vi.fn()
    });
    expect(result).toBe(true);
    expect(pushCloudState).not.toHaveBeenCalled();
    expect(verifyEncryptedCloudRecord).not.toHaveBeenCalled();
    expect(persistCache).not.toHaveBeenCalled();
    expect(preserved).toHaveBeenCalledTimes(1);
  });

  it('keeps the pull accepted but reports an unconfirmed encryption upgrade', async () => {
    const pushCloudState = vi.fn(async () => false);
    const verifyEncryptedCloudRecord = vi.fn(async () => true);
    const showToast = vi.fn();
    const logAppMessage = vi.fn();
    const result = await finalizeSuccessfulCloudPull({
      currentSecret: 'secret', stateToPersist: { balance: 25 }, remoteSnapshot: { balance: 25 },
      fetchedRemoteSnapshot: { balance: 25 }, pulledRevision: 4, diagnosticHttpStatus: 200,
      requiresEncryptionUpgrade: true, mergedLocalData: false, historyMigrationDeferred: false,
      wasUpdated: false, preservedLocalChanges: false, handlers: {},
      sharedState: createCloudWorkspaceSyncState(),
      revisionCoordinator: { recordPulledRevision: vi.fn() },
      persistAcceptedCloudSnapshotCache: async () => { }, isCurrentSession: () => true,
      notifySnapshotApplied: vi.fn(), pushCloudState, verifyEncryptedCloudRecord,
      showToast, logAppMessage
    });
    expect(result).toBe(true);
    expect(pushCloudState).toHaveBeenCalledTimes(1);
    expect(verifyEncryptedCloudRecord).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.any(String), 'error');
    expect(logAppMessage).toHaveBeenCalledWith('[Cloud Security]: Encryption upgrade remains pending.');
  });

  it('pushes a changed snapshot after a successful pull when cloud writes are enabled', async () => {
    const pushCloudState = vi.fn(async () => true);
    await finalizeSuccessfulCloudPull({
      currentSecret: 'secret', stateToPersist: { balance: 30 }, remoteSnapshot: { balance: 25 },
      fetchedRemoteSnapshot: { balance: 25 }, pulledRevision: null, diagnosticHttpStatus: 200,
      requiresEncryptionUpgrade: false, mergedLocalData: false, historyMigrationDeferred: false,
      wasUpdated: true, preservedLocalChanges: false, handlers: {},
      sharedState: createCloudWorkspaceSyncState(),
      revisionCoordinator: { recordPulledRevision: vi.fn() },
      persistAcceptedCloudSnapshotCache: async () => { }, isCurrentSession: () => true,
      notifySnapshotApplied: vi.fn(), pushCloudState, verifyEncryptedCloudRecord: async () => true,
      showToast: vi.fn(), logAppMessage: vi.fn()
    });
    expect(pushCloudState).toHaveBeenCalledTimes(1);
  });
});
