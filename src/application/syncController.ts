
import {
  createPortfolioBackupSnapshot,
  normalizePortfolioBackup,
  type LegacyPortfolioState
} from '../domain/portfolio';
import { commitPortfolioBackupImport } from './backup/backupImport';
import {
  buildPortfolioBackupFilename,
  createPortfolioBackupBlob,
  createPortfolioBackupEnvelope,
  validatePortfolioBackupFileSize
} from '../services/portfolioBackupFile';
import type { PortfolioState } from '../types/portfolio';

import type { PortfolioSettings } from '../domain/portfolioSettings';
import type { ManualPortfolioSyncOperations, ManualPortfolioSyncResult } from './portfolio/manualPortfolioSync';
import { runManualPortfolioSync } from './portfolio/manualPortfolioSync';

type PageDataTrigger = 'navigation' | 'section' | 'refresh';
type PageDataSection =
  | 'performance-history'
  | 'market-insights'
  | 'cash-activity'
  | 'broker-reconciliation'
  | 'settings-user-management';

interface BrokerRuleValues {
  annualRate: string;
  dayCountBasis: string;
  maintenanceMargin: string;
  stopOutRatio: string;
  rolloverTime: string;
  commPerShare: string;
  commVolumePct: string;
  minCommOrder: string;
}

interface CloudPullOptions {
  replaceLocalState?: boolean;
}

export interface PortfolioSyncControllerDependencies {
  getAccountRole: () => ManualPortfolioSyncOperations['role'];
  getAccountSessionKey: () => string | null;
  refreshQuotes: ManualPortfolioSyncOperations['refreshQuotes'];
  refreshBrokerAccount: ManualPortfolioSyncOperations['refreshBrokerAccount'];
  refreshExecutedTrades: ManualPortfolioSyncOperations['refreshExecutedTrades'];
  refreshActiveOrders: ManualPortfolioSyncOperations['refreshActiveOrders'];
  pushCloud: ManualPortfolioSyncOperations['pushCloud'];
  syncClosedHistory: ManualPortfolioSyncOperations['syncClosedHistory'];
  pullGuestSnapshot: ManualPortfolioSyncOperations['pullGuestSnapshot'];
  translateText: (message: string) => string;
  showToast: (message: string, tone: 'success' | 'warning' | 'error') => void;
  logAppMessage: (message: string) => void;
  getSyncStatus: () => { status: string };
  setSyncStatus: (status: { status: 'syncing' | 'synced' | 'error'; text: string }) => void;
}

export interface PortfolioSyncController {
  requestManualSync(): Promise<ManualPortfolioSyncResult>;
}

function notifySyncResult(
  result: ManualPortfolioSyncResult,
  dependencies: PortfolioSyncControllerDependencies
): void {
  const anySourceSucceeded = result.role === 'admin'
    ? Boolean(result.brokerAccount || result.executedTrades || result.activeOrders || result.quotes || result.cloud || result.cloudHistory)
    : Boolean(result.guestSnapshot || result.quotes);
  if (result.success) {
    dependencies.showToast(dependencies.translateText('Portfolio sync completed.'), 'success');
    dependencies.logAppMessage('[Sync]: Broker data, market quotes, portfolio snapshot and Closed History are up to date.');
  } else if (anySourceSucceeded) {
    dependencies.showToast(dependencies.translateText('Portfolio sync completed with issues. Check the activity log.'), 'warning');
    dependencies.logAppMessage('[Sync Warning]: One or more portfolio data sources could not be refreshed.');
  } else {
    dependencies.showToast(dependencies.translateText('Could not sync portfolio. Check your connection and try again.'), 'error');
    dependencies.logAppMessage('[Sync Error]: No portfolio data source completed successfully.');
  }
}

/** Coalesces manual sync per authenticated account generation and rejects stale status publication. */
export function createPortfolioSyncController(
  dependencies: PortfolioSyncControllerDependencies
): PortfolioSyncController {
  const activeSyncs = new Map<string, Promise<ManualPortfolioSyncResult>>();
  const requestManualSync = async (): Promise<ManualPortfolioSyncResult> => {
    const role = dependencies.getAccountRole();
    const getCurrentSessionKey = () => dependencies.getAccountSessionKey() ?? `role:${dependencies.getAccountRole() || 'none'}`;
    const sessionKey = getCurrentSessionKey();
    const existing = activeSyncs.get(sessionKey);
    if (existing) return existing;

    if (dependencies.getSyncStatus().status !== 'conflict') {
      dependencies.setSyncStatus({ status: 'syncing', text: 'Portfolio sync in progress' });
    }

    const request = (async (): Promise<ManualPortfolioSyncResult> => {
      try {
        const result = await runManualPortfolioSync({
          role,
          refreshBrokerAccount: dependencies.refreshBrokerAccount,
          refreshExecutedTrades: dependencies.refreshExecutedTrades,
          refreshActiveOrders: dependencies.refreshActiveOrders,
          refreshQuotes: dependencies.refreshQuotes,
          pushCloud: dependencies.pushCloud,
          syncClosedHistory: dependencies.syncClosedHistory,
          pullGuestSnapshot: dependencies.pullGuestSnapshot
        });
        if (getCurrentSessionKey() === sessionKey) {
          notifySyncResult(result, dependencies);
          if (dependencies.getSyncStatus().status !== 'conflict') {
            dependencies.setSyncStatus({
              status: result.success ? 'synced' : 'error',
              text: result.role === 'guest'
                ? result.success ? 'Assigned data refreshed' : 'Assigned data refresh failed'
                : result.success ? 'Synced' : 'Sync failed'
            });
          }
        }
        return result;
      } catch {
        if (getCurrentSessionKey() === sessionKey) {
          if (dependencies.getSyncStatus().status !== 'conflict') {
            dependencies.setSyncStatus({ status: 'error', text: 'Sync failed' });
          }
          dependencies.logAppMessage('[Sync Error]: The manual synchronization coordinator failed unexpectedly.');
          dependencies.showToast(dependencies.translateText('Could not sync portfolio. Check your connection and try again.'), 'error');
        }
        return { role, success: false, quotes: false };
      }
    })();

    activeSyncs.set(sessionKey, request);
    try {
      return await request;
    } finally {
      if (activeSyncs.get(sessionKey) === request) activeSyncs.delete(sessionKey);
    }
  };

  return { requestManualSync };
}

export interface SyncControllerDependencies {
  manualSync: PortfolioSyncController;
  requestPageData(view: string, trigger: PageDataTrigger, section?: PageDataSection): Promise<boolean>;
  pushCloudState(force?: boolean, immediate?: boolean): Promise<boolean>;
  syncCloudState(mode: 'push' | 'pull', options?: CloudPullOptions): Promise<boolean>;
  savePortfolioSettings(settings: PortfolioSettings): Promise<boolean>;
  resetPortfolioSettings(): Promise<boolean>;
  saveBrokerRules(values: BrokerRuleValues): Promise<boolean>;
  resetBrokerRules(): Promise<boolean>;
  saveApiKeys(secret: string): Promise<boolean>;
  changeRefreshInterval(intervalMs: string, refreshNow?: boolean): Promise<number>;
  exportBackup(): Promise<void>;
  resetWorkspace(): Promise<void>;
  importBackup(file: File): Promise<void>;
}

export interface SyncController extends Omit<SyncControllerDependencies, 'manualSync'> {
  requestManualSync(): Promise<ManualPortfolioSyncResult>;
}

export function createSyncController(dependencies: SyncControllerDependencies): SyncController {
  return {
    requestManualSync: () => dependencies.manualSync.requestManualSync(),
    requestPageData: (view, trigger, section) => dependencies.requestPageData(view, trigger, section),
    pushCloudState: (force, immediate) => dependencies.pushCloudState(force, immediate),
    syncCloudState: (mode, options) => dependencies.syncCloudState(mode, options),
    savePortfolioSettings: (settings) => dependencies.savePortfolioSettings(settings),
    resetPortfolioSettings: () => dependencies.resetPortfolioSettings(),
    saveBrokerRules: (values) => dependencies.saveBrokerRules(values),
    resetBrokerRules: () => dependencies.resetBrokerRules(),
    saveApiKeys: (secret) => dependencies.saveApiKeys(secret),
    changeRefreshInterval: (intervalMs, refreshNow) => dependencies.changeRefreshInterval(intervalMs, refreshNow),
    exportBackup: () => dependencies.exportBackup(),
    resetWorkspace: () => dependencies.resetWorkspace(),
    importBackup: (file) => dependencies.importBackup(file)
  };
}


export interface PortfolioBackupControllerDependencies {
  getState(): PortfolioState;
  commitState(state: Partial<PortfolioState>): boolean;
  pushCloudState(forceImmediate: boolean, announceProgress: boolean): Promise<boolean>;
  renderBoard(): void;
  logDiagnostic(level: 'info' | 'warn', error?: unknown): void;
  logAppMessage(message: string): void;
  translateText(message: string): string;
  showToast(message: string, tone: 'error'): void;
  confirm(message: string): boolean;
  now?: () => number;
}

export interface PortfolioBackupController {
  exportJSON(): void;
  importFile(file: File): Promise<void>;
}

/** Coordinates backup serialization and the single atomic local-import commit. */
export function createPortfolioBackupController(
  dependencies: PortfolioBackupControllerDependencies
): PortfolioBackupController {
  const now = dependencies.now ?? Date.now;
  const exportJSON = (): void => {
    const exportState = createPortfolioBackupSnapshot(dependencies.getState());
    const backupBlob = createPortfolioBackupBlob(createPortfolioBackupEnvelope(exportState, new Date(now())));
    const downloadUrl = URL.createObjectURL(backupBlob);
    const downloadAnchor = document.createElement('a');
    downloadAnchor.href = downloadUrl;
    downloadAnchor.download = buildPortfolioBackupFilename(new Date(now()));
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1_000);
    dependencies.logDiagnostic('info');
  };

  const importFile = async (file: File): Promise<void> => {
    try {
      validatePortfolioBackupFileSize(file.size);
      const parsed: unknown = JSON.parse(await file.text());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'marginBalance' in parsed) {
        delete (parsed as Record<string, unknown>).marginBalance;
      }
      const importedState: LegacyPortfolioState = normalizePortfolioBackup(parsed, now());
      const importedPositionCount = Object.keys(importedState.positions || {}).length;
      const importedCashHoldingCount = Array.isArray(importedState.cashCushion?.holdings)
        ? importedState.cashCushion.holdings.length
        : 0;
      if (!dependencies.confirm(
        `Restore "${file.name}" (${importedPositionCount} margin positions, ${importedCashHoldingCount} cash holdings)? ` +
        `This replaces this browser's portfolio and, if cloud sync is available, the shared administrator workspace. ` +
        `Export a current backup first if you may need the existing data.`
      )) {
        dependencies.logAppMessage('[Backup Import]: Import cancelled; the current portfolio was not changed.');
        return;
      }

      importedState.lastUpdated = now();
      commitPortfolioBackupImport(
        importedState,
        (snapshot) => dependencies.commitState(snapshot as Partial<PortfolioState>),
        dependencies.translateText('Backup transaction history conflicts with this device or is not supported.')
      );
      // importState is already the atomic local commit; enqueue cloud sync only
      // after it succeeds instead of persisting the same snapshot a second time.
      await dependencies.pushCloudState(true, true);
      dependencies.renderBoard();
      dependencies.logDiagnostic('info');
    } catch (error) {
      dependencies.logDiagnostic('warn', error);
      const message = error instanceof Error ? error.message : String(error);
      dependencies.showToast(`Backup import failed: ${message}`, 'error');
    }
  };

  return { exportJSON, importFile };
}
