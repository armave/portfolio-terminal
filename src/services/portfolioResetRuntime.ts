import type { PortfolioState } from '../types/portfolio';

export interface PortfolioResetRuntimeDependencies {
  isSessionCurrent: () => boolean;
  confirmReset: () => boolean;
  getPreviousState: () => PortfolioState;
  resetStore: (now: number) => PortfolioState;
  saveLocalSnapshot: (state: PortfolioState) => Promise<boolean>;
  getPreviousDeviceActiveView: () => string | null;
  restoreDeviceActiveView: (view: string | null) => void;
  restorePreviousState: (state: PortfolioState) => void;
  queueCloudSnapshotPush: () => void;
  clearCloudHistory: () => Promise<boolean>;
  renderBoard: () => void;
  showToast: (message: string, tone: 'error') => void;
  logDiagnostic: (level: 'error', category: 'browser-storage' | 'cloud-sync', error?: unknown) => void;
  logMessage: (message: string) => void;
}

/** Owns the session-guarded portfolio reset lifecycle and local/cloud rollback. */
export async function resetPortfolioRuntime(dependencies: PortfolioResetRuntimeDependencies): Promise<void> {
  if (!dependencies.isSessionCurrent()) return;
  if (!dependencies.confirmReset()) return;
  if (!dependencies.isSessionCurrent()) return;

  const previousState = dependencies.getPreviousState();
  const previousDeviceActiveView = dependencies.getPreviousDeviceActiveView();
  const resetState = dependencies.resetStore(Date.now());
  const localSnapshotSaved = await dependencies.saveLocalSnapshot(resetState);

  // A session switch during the awaited storage commit must not queue work through the next account.
  if (!dependencies.isSessionCurrent()) return;

  if (!localSnapshotSaved) {
    dependencies.restoreDeviceActiveView(previousDeviceActiveView);
    dependencies.restorePreviousState(previousState);
    dependencies.renderBoard();
    dependencies.showToast(
      'Portfolio reset was cancelled because the complete local snapshot could not be saved. Your previous portfolio and history have been retained.',
      'error'
    );
    dependencies.logMessage('[System]: Portfolio reset cancelled; local storage could not commit the portfolio and history together.');
    return;
  }

  dependencies.queueCloudSnapshotPush();
  dependencies.renderBoard();
  dependencies.logMessage('[System]: Portfolio reset to a clean blank slate.');

  try {
    const historyCleared = await dependencies.clearCloudHistory();
    if (!dependencies.isSessionCurrent()) return;
    if (!historyCleared) {
      throw new Error('The cloud history reset was not confirmed. Verify cloud access and retry.');
    }
    dependencies.logMessage('[System]: Closed trade history cleared from KV cloud.');
  } catch (error) {
    if (!dependencies.isSessionCurrent()) return;
    const detail = error instanceof Error ? error.message : 'Unknown cloud history error.';
    dependencies.logDiagnostic('error', 'cloud-sync', error);
    dependencies.showToast(
      'The portfolio was reset locally, but cloud closed history could not be cleared. Restore cloud access and retry the reset.',
      'error'
    );
    dependencies.logMessage(`[KV Cloud Error]: Closed history reset failed: ${detail}`);
  }
}
