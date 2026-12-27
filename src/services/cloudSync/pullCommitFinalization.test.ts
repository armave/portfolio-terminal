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
});
