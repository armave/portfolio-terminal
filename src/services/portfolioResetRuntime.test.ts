import { describe, expect, it, vi } from 'vitest';
import { resetPortfolioRuntime, type PortfolioResetRuntimeDependencies } from './portfolioResetRuntime';
import { createBlankPortfolioState } from '../store/portfolioDefaults';

function fixture() {
  const previous = createBlankPortfolioState(100);
  const reset = createBlankPortfolioState(200);
  const calls: string[] = [];
  let sessionCurrent = true;
  const dependencies: PortfolioResetRuntimeDependencies = {
    isSessionCurrent: () => sessionCurrent,
    confirmReset: vi.fn(() => true),
    getPreviousState: () => previous,
    resetStore: vi.fn(() => reset),
    saveLocalSnapshot: vi.fn(async () => true),
    getPreviousDeviceActiveView: () => 'BALANCE',
    restoreDeviceActiveView: vi.fn((view) => calls.push(`view:${view}`)),
    restorePreviousState: vi.fn((state) => calls.push(state === previous ? 'restore' : 'wrong-state')),
    queueCloudSnapshotPush: vi.fn(() => calls.push('push')),
    clearCloudHistory: vi.fn(async () => true),
    renderBoard: vi.fn(() => calls.push('render')),
    showToast: vi.fn((_message, tone) => calls.push(`toast:${tone}`)),
    logDiagnostic: vi.fn((_level, category) => calls.push(`diagnostic:${category}`)),
    logMessage: vi.fn((message) => calls.push(message))
  };
  return { dependencies, calls, previous, reset, invalidate: () => { sessionCurrent = false; } };
}

describe('portfolio reset runtime', () => {
  it('cancels before mutating when confirmation is declined', async () => {
    const fixtureValue = fixture();
    vi.mocked(fixtureValue.dependencies.confirmReset).mockReturnValue(false);
    await resetPortfolioRuntime(fixtureValue.dependencies);
    expect(fixtureValue.dependencies.resetStore).not.toHaveBeenCalled();
    expect(fixtureValue.dependencies.saveLocalSnapshot).not.toHaveBeenCalled();
  });

  it('rolls back the store and active view when the local snapshot cannot be saved', async () => {
    const fixtureValue = fixture();
    vi.mocked(fixtureValue.dependencies.saveLocalSnapshot).mockResolvedValue(false);
    await resetPortfolioRuntime(fixtureValue.dependencies);
    expect(fixtureValue.dependencies.restoreDeviceActiveView).toHaveBeenCalledWith('BALANCE');
    expect(fixtureValue.dependencies.restorePreviousState).toHaveBeenCalledWith(fixtureValue.previous);
    expect(fixtureValue.dependencies.queueCloudSnapshotPush).not.toHaveBeenCalled();
    expect(fixtureValue.dependencies.clearCloudHistory).not.toHaveBeenCalled();
  });

  it('preserves reset rollback and clears cloud history after durable local save', async () => {
    const fixtureValue = fixture();
    await resetPortfolioRuntime(fixtureValue.dependencies);
    expect(fixtureValue.dependencies.saveLocalSnapshot).toHaveBeenCalledWith(fixtureValue.reset);
    expect(fixtureValue.dependencies.queueCloudSnapshotPush).toHaveBeenCalledOnce();
    expect(fixtureValue.dependencies.clearCloudHistory).toHaveBeenCalledOnce();
  });

  it('keeps remote cloud-history error details out of the activity log after local reset', async () => {
    const fixtureValue = fixture();
    const sensitiveMessage = 'Authorization: Bearer cloud-secret https://worker.example/history?token=private';
    const remoteError = new Error(sensitiveMessage);
    vi.mocked(fixtureValue.dependencies.clearCloudHistory).mockRejectedValue(remoteError);

    await resetPortfolioRuntime(fixtureValue.dependencies);

    expect(fixtureValue.dependencies.logDiagnostic).toHaveBeenCalledWith('error', 'cloud-sync', remoteError);
    expect(fixtureValue.dependencies.logMessage).toHaveBeenCalledWith(
      '[KV Cloud Error]: Closed history reset failed; the local portfolio reset was saved and cloud history needs retry.'
    );
    expect(fixtureValue.dependencies.showToast).toHaveBeenCalledWith(
      'The portfolio was reset locally, but cloud closed history could not be cleared. Restore cloud access and retry the reset.',
      'error'
    );
    expect(JSON.stringify(vi.mocked(fixtureValue.dependencies.logMessage).mock.calls)).not.toContain(sensitiveMessage);
  });

  it('does not apply a cloud-history result after session invalidation', async () => {
    const fixtureValue = fixture();
    vi.mocked(fixtureValue.dependencies.clearCloudHistory).mockImplementation(async () => {
      fixtureValue.invalidate();
      return true;
    });
    await resetPortfolioRuntime(fixtureValue.dependencies);
    expect(fixtureValue.calls.some((call) => call.includes('Closed trade history cleared'))).toBe(false);
  });

  it('does not queue cloud work when the session changes during local snapshot persistence', async () => {
    const fixtureValue = fixture();
    vi.mocked(fixtureValue.dependencies.saveLocalSnapshot).mockImplementation(async () => {
      fixtureValue.invalidate();
      return true;
    });
    await resetPortfolioRuntime(fixtureValue.dependencies);
    expect(fixtureValue.dependencies.queueCloudSnapshotPush).not.toHaveBeenCalled();
    expect(fixtureValue.dependencies.clearCloudHistory).not.toHaveBeenCalled();
    expect(fixtureValue.dependencies.renderBoard).not.toHaveBeenCalled();
  });

});

