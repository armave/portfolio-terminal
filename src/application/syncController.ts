
import {
  createPortfolioDataLoadingRuntime,
  type PortfolioDataLoadingRuntime,
  type PortfolioDataLoadingRuntimeDependencies
} from './portfolioDataLoadingRuntime';

import type { BrokerAssumptions, PortfolioState } from '../types/portfolio';
import { getLatestRolloverTimestamp } from '../domain/rolloverCalendar';
import { normalizeBrokerAssumptions } from '../domain/brokerAssumptions';

import { createAdminClosedHistorySyncOperation, type AdminClosedHistorySyncOperationDependencies } from './history/adminClosedHistorySyncOperation';
import { createTradesHistorySyncRuntime, type TradesHistorySyncMode, type TradesHistorySyncSource } from './history/tradesHistorySyncRuntime';
import { createFreedomMarginFeeAllocationInputKey } from '../domain/freedomMarginFees';
import { addBrokerEventListener } from '../services/brokerEventBus';


import { createStartupCloudWriteGate } from '../services/startupCloudWriteGate';
import { createCloudStatePushCoordinator } from '../services/cloudStatePushCoordinator';
import { syncCloudState as syncCloudStateService } from '../services/api';
import { applyPortfolioDerivedCache, extractPortfolioDerivedCache } from '../domain/portfolioDerivedCache';
import { launchBackgroundTask } from '../services/launchBackgroundTask';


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


import { DEFAULT_PORTFOLIO_SETTINGS, normalizePortfolioSettings, type PortfolioSettings } from '../domain/portfolioSettings';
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
        (snapshot) => dependencies.commitState(snapshot as unknown as Partial<PortfolioState>),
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


export interface CloudSyncSession {
  identity: string;
  generation: number;
}

export interface CloudSyncPortfolioStore {
  getState(): PortfolioState;
  replaceFromConfirmedCloudPull(state: PortfolioState): boolean;
  replaceFromAuthoritativeCloudSnapshotWithRecovery(
    state: PortfolioState,
    isCurrentSession: () => boolean
  ): Promise<boolean>;
  importState(state: Partial<PortfolioState>): boolean;
}

export interface CloudSyncControllerDependencies {
  getAccountRole(): 'admin' | 'guest' | null;
  canWriteCloudState(): boolean;
  areHeaderCredentialsConfigured(): boolean;
  pullGuestPortfolioSnapshot(): Promise<boolean>;
  captureSession(): CloudSyncSession | null;
  isSessionCurrent(session: CloudSyncSession): boolean;
  store: CloudSyncPortfolioStore;
  createBlankPortfolioState(): PortfolioState;
  migrateLegacyCloudHoldingsToPositions(
    state: Partial<PortfolioState>,
    fallback: Partial<PortfolioState>
  ): Partial<PortfolioState>;
  loadSavedState(state: Partial<PortfolioState>): Partial<PortfolioState>;
  setCloudStatus(status: string, text: string): void;
  getCloudSyncStatus(): { status: string };
  setCloudSyncStatus(status: {
    text: string;
    status: 'syncing' | 'synced' | 'conflict' | 'error';
    lastSyncedAt?: number;
  }): void;
  shouldApplyCloudSyncStatusOutcome(status: 'synced' | 'error' | 'conflict', currentStatus: string, announceProgress: boolean): boolean;
  showToast(message: string, variant?: string): void;
  logAppMessage(message: string): void;
  logDiagnostic(level: 'warn', error: unknown): void;
  translateText(message: string): string;
  setActiveView(view: string): void;
  scrollWorkspace(): void;
  recordMetric(name: 'cloud-sync-snapshot' | 'cloud-sync', outcome: 'success' | 'conflict' | 'error', durationMs: number): void;
  now?: () => number;
}

export interface CloudSyncController {
  pushStateToCloud(forceImmediate?: boolean, announceProgress?: boolean): Promise<boolean>;
  syncCloudState(
    mode?: 'push' | 'pull',
    options?: {
      protectLocalEditsDuringPull?: boolean;
      replaceLocalState?: boolean;
      announceProgress?: boolean;
      cloudAuthoritative?: boolean;
      skipUnchangedSnapshotOnStartup?: boolean;
      onSnapshotApplied?: () => void;
    }
  ): Promise<boolean>;
  clearPendingCloudWrite(): void;
  beginWorkspaceActivation(): void;
  releaseStartupCloudWrites(): void;
  pullCloudAndRewriteLocal(
    parsedState: Record<string, unknown>,
    replaceLocalState?: boolean,
    cloudAuthoritative?: boolean,
    isCurrentSession?: () => boolean
  ): Promise<void>;
}

/** Owns the admin cloud-write gate, session-scoped checkpoints and accepted snapshot reconciliation. */
export function createCloudSyncController(
  dependencies: CloudSyncControllerDependencies
): CloudSyncController {
  const now = dependencies.now ?? Date.now;
  const startupCloudWriteGate = createStartupCloudWriteGate();
  const cloudStatePushCoordinator = createCloudStatePushCoordinator();
  let gistSyncTimeout: ReturnType<typeof setTimeout> | null = null;
  let activeCloudStateWrite: Promise<boolean> | null = null;

  const clearPendingCloudWrite = (): void => {
    if (gistSyncTimeout) clearTimeout(gistSyncTimeout);
    gistSyncTimeout = null;
  };

  const pullCloudAndRewriteLocal = async (
    parsedState: Record<string, unknown>,
    replaceLocalState = false,
    cloudAuthoritative = false,
    isCurrentSession: () => boolean = () => true
  ): Promise<void> => {
    if (!isCurrentSession()) return;
    const currentState = dependencies.store.getState();
    const currentView = currentState.activeView;
    // A legacy cloud snapshot is migrated against cloud defaults and its own
    // closed trades, never against positions retained only on this device.
    const migrationFallback: Partial<PortfolioState> = cloudAuthoritative
      ? {
        ...dependencies.createBlankPortfolioState(),
        closedTrades: Array.isArray(parsedState.closedTrades)
          ? parsedState.closedTrades as PortfolioState['closedTrades']
          : []
      }
      : currentState;
    const compatibleCloudState = dependencies.migrateLegacyCloudHoldingsToPositions(
      parsedState as unknown as Partial<PortfolioState>,
      migrationFallback
    );
    const mergedStateBase = cloudAuthoritative
      ? {
        ...dependencies.createBlankPortfolioState(),
        ...compatibleCloudState,
        // Device-owned credentials and independently persisted history stay local.
        gatewaySecret: currentState.gatewaySecret,
        marginBalance: (currentState as unknown as Record<string, unknown>).marginBalance,
        brokerExecutedTrades: currentState.brokerExecutedTrades,
        cashflows: currentState.cashflows,
        closedHistory: currentState.closedHistory
      }
      : { ...currentState, ...compatibleCloudState };
    const mergedState = applyPortfolioDerivedCache(
      mergedStateBase as PortfolioState,
      extractPortfolioDerivedCache(currentState)
    );
    // Older encrypted cloud records may contain provider keys. Keep this device's
    // values instead; credentials are not shared portfolio state.
    const currentDeviceCredentials = dependencies.store.getState();
    mergedState.apiKeys = currentDeviceCredentials.apiKeys;
    mergedState.gatewaySecret = currentDeviceCredentials.gatewaySecret;

    if (dependencies.getAccountRole() === 'guest') {
      mergedState.activeView = 'CASH_CUSHION';
    } else if (!cloudAuthoritative && !parsedState?.activeView && currentView) {
      mergedState.activeView = currentView;
    }
    if (!isCurrentSession()) return;
    const applied = replaceLocalState
      ? dependencies.store.replaceFromConfirmedCloudPull(mergedState)
      : cloudAuthoritative
        ? await dependencies.store.replaceFromAuthoritativeCloudSnapshotWithRecovery(mergedState, isCurrentSession)
        : dependencies.store.importState(mergedState);
    if (!isCurrentSession()) return;
    if (!applied) {
      const message = replaceLocalState
        ? 'Cloud snapshot could not be applied to this device. The local portfolio was preserved.'
        : cloudAuthoritative
          ? 'Cloud snapshot could not be applied to this device. The local portfolio was preserved.'
          : 'Cloud portfolio could not be merged because its transaction journal conflicts with this device. The local state was preserved.';
      throw new Error(dependencies.translateText(message));
    }
    dependencies.setActiveView(dependencies.store.getState().activeView);
    dependencies.scrollWorkspace();
  };

  const flushDeferredStartupCloudWrite = (): void => {
    launchBackgroundTask(
      async () => {
        const saved = await pushStateToCloud();
        if (!saved) console.warn('[Startup Cloud Sync]: Pending cloud write was not confirmed; retry from the KV status control.');
      },
      (error) => dependencies.logDiagnostic('warn', error)
    );
  };

  const releaseStartupCloudWrites = (): void => {
    if (startupCloudWriteGate.releaseAfterAcceptedStartupPull()) flushDeferredStartupCloudWrite();
  };

  const pushStateToCloud = async (
    forceImmediate = false,
    announceProgress = false
  ): Promise<boolean> => {
    if (!dependencies.canWriteCloudState()) {
      clearPendingCloudWrite();
      return false;
    }

    if (!dependencies.areHeaderCredentialsConfigured()) {
      dependencies.setCloudStatus('idle', 'ADD SECRET');
      return false;
    }

    if (startupCloudWriteGate.deferWrite()) return false;

    // A cloud checkpoint reads the latest canonical snapshot; it must not commit a
    // timestamp-only PortfolioStore mutation or notify every portfolio subscriber.
    const requestSession = dependencies.captureSession();
    if (!requestSession) return false;
    const sessionKey = `${requestSession.identity}:${requestSession.generation}`;

    const doPush = async (): Promise<boolean> => {
      const request = cloudStatePushCoordinator.run(sessionKey, async ({ announceProgress: reportProgress }) => {
        if (!dependencies.isSessionCurrent(requestSession)) return false;
        try {
          const ok = await syncCloudState('push', { announceProgress: reportProgress });
          if (ok) {
            dependencies.setCloudStatus('synced', 'UPDATED');
            return true;
          }
          dependencies.setCloudStatus('error', 'FAIL');
          return false;
        } catch (error: unknown) {
          dependencies.logDiagnostic('warn', error);
          dependencies.setCloudStatus('error', 'FAIL');
          return false;
        }
      }, announceProgress);
      activeCloudStateWrite = request;
      try {
        return await request;
      } finally {
        if (activeCloudStateWrite === request) activeCloudStateWrite = null;
      }
    };

    if (forceImmediate) {
      clearPendingCloudWrite();
      return doPush();
    }

    clearPendingCloudWrite();
    gistSyncTimeout = setTimeout(() => { void doPush(); }, 600);
    return true;
  };

  const syncCloudState = async (
    mode: 'push' | 'pull' = 'push',
    pullOptions: {
      protectLocalEditsDuringPull?: boolean;
      replaceLocalState?: boolean;
      announceProgress?: boolean;
      cloudAuthoritative?: boolean;
      skipUnchangedSnapshotOnStartup?: boolean;
      onSnapshotApplied?: () => void;
    } = {}
  ): Promise<boolean> => {
    const operationStartedAt = now();
    if (dependencies.getAccountRole() === 'guest') {
      if (mode === 'pull') return dependencies.pullGuestPortfolioSnapshot();
      return false;
    }
    const confirmedReplacement = mode === 'pull' && pullOptions.replaceLocalState === true;
    const requestSession = dependencies.captureSession();
    const wasStartupSuppressed = confirmedReplacement
      ? startupCloudWriteGate.beginConfirmedReplacement()
      : false;
    const finishConfirmedReplacement = (succeeded: boolean): void => {
      const disposition = startupCloudWriteGate.finishConfirmedReplacement(succeeded, wasStartupSuppressed);
      if (disposition === 'flush') flushDeferredStartupCloudWrite();
    };
    if (confirmedReplacement) {
      const hadDebouncedCloudWrite = gistSyncTimeout !== null;
      clearPendingCloudWrite();
      if (hadDebouncedCloudWrite) startupCloudWriteGate.deferWrite();
      if (activeCloudStateWrite) await activeCloudStateWrite;
      if (!requestSession || !dependencies.isSessionCurrent(requestSession)) return false;
    }

    let succeeded: boolean;
    try {
      succeeded = await syncCloudStateService(mode, {
        state: dependencies.store.getState(),
        getState: () => dependencies.store.getState(),
        isCurrentSession: () => requestSession !== null && dependencies.isSessionCurrent(requestSession),
        allowCloudWrites: dependencies.canWriteCloudState(),
        protectLocalEditsDuringPull: pullOptions.protectLocalEditsDuringPull === true,
        replaceLocalState: pullOptions.replaceLocalState === true,
        cloudAuthoritative: pullOptions.cloudAuthoritative !== false,
        onLocalChangesPreserved: () => { startupCloudWriteGate.deferWrite(); },
        onSnapshotApplied: pullOptions.onSnapshotApplied ? () => {
          dependencies.recordMetric('cloud-sync-snapshot', 'success', now() - operationStartedAt);
          pullOptions.onSnapshotApplied?.();
        } : undefined,
        pullCloudAndRewriteLocal,
        applyAutoReconciledState: async (parsedState, cloudAuthoritative = false) => {
          const currentState = dependencies.store.getState();
          const migrationFallback: Partial<PortfolioState> = cloudAuthoritative
            ? {
              ...dependencies.createBlankPortfolioState(),
              closedTrades: Array.isArray(parsedState.closedTrades)
                ? parsedState.closedTrades as PortfolioState['closedTrades']
                : []
            }
            : currentState;
          const compatibleCloudState = dependencies.migrateLegacyCloudHoldingsToPositions(
            parsedState as unknown as Partial<PortfolioState>,
            migrationFallback
          );
          const mergedStateBase = cloudAuthoritative
            ? {
              ...dependencies.createBlankPortfolioState(),
              ...compatibleCloudState,
              // Device-owned credentials and independently persisted history stay local.
              gatewaySecret: currentState.gatewaySecret,
              marginBalance: (currentState as unknown as Record<string, unknown>).marginBalance,
              brokerExecutedTrades: currentState.brokerExecutedTrades,
              cashflows: currentState.cashflows,
              closedHistory: currentState.closedHistory
            }
            : { ...currentState, ...compatibleCloudState };
          const mergedState = applyPortfolioDerivedCache(
            mergedStateBase as PortfolioState,
            extractPortfolioDerivedCache(currentState)
          );
          const applied = cloudAuthoritative
            ? await dependencies.store.replaceFromAuthoritativeCloudSnapshotWithRecovery(
              mergedState,
              () => requestSession !== null && dependencies.isSessionCurrent(requestSession)
            )
            : dependencies.store.importState(dependencies.loadSavedState(mergedState));
          if (!applied) return false;
          return true;
        },
        showToast: dependencies.showToast,
        logAppMessage: dependencies.logAppMessage,
        onPushStart: () => {
          if (pullOptions.announceProgress !== true) return;
          dependencies.setCloudStatus('syncing', 'WRITING...');
          dependencies.setCloudSyncStatus({ text: 'Cloud sync in progress', status: 'syncing' });
        },
        onStatusChange: (status) => {
          if (!dependencies.shouldApplyCloudSyncStatusOutcome(
            status,
            dependencies.getCloudSyncStatus().status,
            pullOptions.announceProgress === true
          )) return;
          const synced = status === 'synced';
          const conflict = status === 'conflict';
          dependencies.setCloudStatus(
            synced ? 'synced' : 'error',
            synced ? 'READY' : conflict ? 'CONFLICT' : 'UNAVAILABLE'
          );
          dependencies.setCloudSyncStatus(synced
            ? { text: 'Synced', status: 'synced', lastSyncedAt: now() }
            : conflict
              ? { text: 'Cloud sync conflict — recovery required', status: 'conflict' }
              : { text: 'Sync failed', status: 'error' });
          dependencies.recordMetric(
            'cloud-sync',
            synced ? 'success' : conflict ? 'conflict' : 'error',
            now() - operationStartedAt
          );
        }
      });
    } catch (error) {
      if (confirmedReplacement && requestSession && dependencies.isSessionCurrent(requestSession)) {
        finishConfirmedReplacement(false);
      }
      throw error;
    }

    if (confirmedReplacement) {
      if (!requestSession || !dependencies.isSessionCurrent(requestSession)) return false;
      finishConfirmedReplacement(succeeded);
    } else if (mode === 'pull' && succeeded && dependencies.getAccountRole() === 'admin') {
      releaseStartupCloudWrites();
    }
    return succeeded;
  };

  return {
    pushStateToCloud,
    syncCloudState,
    clearPendingCloudWrite,
    beginWorkspaceActivation: () => startupCloudWriteGate.beginWorkspaceActivation(),
    releaseStartupCloudWrites,
    pullCloudAndRewriteLocal
  };
}


export interface AdminClosedHistorySyncController {
  sync(
    source?: TradesHistorySyncSource,
    mode?: TradesHistorySyncMode,
    forceRefresh?: boolean
  ): Promise<boolean>;
  bind(): () => void;
}

/** Owns the session-scoped closed-history operation and coalesces all entry points by allocator inputs. */
export function createAdminClosedHistorySyncController(
  dependencies: AdminClosedHistorySyncOperationDependencies
): AdminClosedHistorySyncController {
  const perform = createAdminClosedHistorySyncOperation(dependencies);
  const runtime = createTradesHistorySyncRuntime({
    getSessionKey: () => {
      if (dependencies.getAccountRole() !== 'admin') return null;
      const session = dependencies.sessionGuard.capture();
      return session ? `${session.identity}:${session.generation}` : null;
    },
    perform: ({ mode, source, forceRefresh }) => perform(mode, source, forceRefresh)
  });

  const getCoalesceKey = (): string => {
    const current = dependencies.store.getState();
    const storedExecutions = dependencies.brokerAdapter.normalizeExecutions(
      dependencies.loadSavedHistory().brokerExecutedTrades,
      { source: 'cache' }
    ).data;
    const brokerExecutions = current.brokerExecutedTrades?.length
      ? current.brokerExecutedTrades
      : storedExecutions;
    return createFreedomMarginFeeAllocationInputKey(
      current.cashflows || [],
      brokerExecutions,
      current.closedTrades || [],
      {
        trancheTypes: current.activeTrancheTypes || {},
        trancheMixes: current.activeTrancheMixes || {},
        openAppPositions: brokerExecutions.length > 0 ? {} : current.positions || {}
      }
    );
  };

  const sync = (
    source: TradesHistorySyncSource = 'scheduler',
    mode: TradesHistorySyncMode = 'refresh',
    forceRefresh = false
  ): Promise<boolean> => runtime.run({
    mode,
    source,
    forceRefresh,
    coalesceKey: getCoalesceKey()
  });

  const bind = (): (() => void) => addBrokerEventListener(
    'broker:request-closed-history-sync-and-wait',
    (request) => {
      void sync('trades-desk', request.mode, request.forceRefresh).then(
        request.resolve,
        () => request.resolve(false)
      );
    }
  );

  return { sync, bind };
}


export interface BrokerRulesFormValues {
  annualRate: string;
  dayCountBasis: string;
  maintenanceMargin: string;
  stopOutRatio: string;
  rolloverTime: string;
  commPerShare: string;
  commVolumePct: string;
  minCommOrder: string;
}

export interface BrokerRulesControllerDependencies {
  rules: BrokerAssumptions;
  defaultRules: BrokerAssumptions;
  getState(): PortfolioState;
  loadSavedRules(): unknown;
  updateAssumptions(rules: BrokerAssumptions): boolean;
  clearSavedRules(): void;
  setLastRolloverTimestamp(timestamp: number): boolean;
  saveState(afterSave: () => Promise<boolean>): void;
  pushCloudState(): Promise<boolean>;
  showToast(message: string, tone: 'error'): void;
  verifyRules(): void;
  renderBoard(): void;
  now?: () => Date;
}

export interface BrokerRulesController {
  getDailyRate(): number;
  load(): void;
  save(values: BrokerRulesFormValues): void;
  reset(): void;
}

/** Owns broker-assumption editing while leaving the canonical assumptions in PortfolioStore. */
export function createBrokerRulesController(
  dependencies: BrokerRulesControllerDependencies
): BrokerRulesController {
  const now = dependencies.now ?? (() => new Date());

  const getDailyRate = (): number =>
    dependencies.rules.annualBorrowRate / dependencies.rules.dayCountBasis;

  const load = (): void => {
    const savedRules = dependencies.loadSavedRules();
    const normalized = normalizeBrokerAssumptions(savedRules, dependencies.getState().brokerAssumptions);
    Object.assign(dependencies.rules, normalized);
    if (savedRules !== null) dependencies.updateAssumptions(normalized);
  };

  const save = (values: BrokerRulesFormValues): void => {
    const [rolloverHour, rolloverMinute] = values.rolloverTime.split(':').map(Number);
    const previousRollover = `${dependencies.rules.rolloverHour}:${dependencies.rules.rolloverMinute}`;
    const requestedMaintenance = Number(values.maintenanceMargin) / 100;
    const requestedStopOut = Number(values.stopOutRatio) / 100;
    if (requestedStopOut > requestedMaintenance) {
      dependencies.showToast('Stop-out equity must not exceed maintenance equity.', 'error');
      return;
    }
    const updatedRules = normalizeBrokerAssumptions({
      ...dependencies.rules,
      annualBorrowRate: Number(values.annualRate) / 100,
      dayCountBasis: Number(values.dayCountBasis),
      maintenanceEquityRatio: requestedMaintenance,
      stopOutRatio: requestedStopOut,
      rolloverHour,
      rolloverMinute,
      commissionPerShare: Number(values.commPerShare),
      commissionRatePct: Number(values.commVolumePct) / 100,
      commissionMin: Number(values.minCommOrder)
    }, dependencies.rules);
    if (!dependencies.updateAssumptions(updatedRules)) return;
    Object.assign(dependencies.rules, updatedRules);
    const nextRollover = `${dependencies.rules.rolloverHour}:${dependencies.rules.rolloverMinute}`;
    if (previousRollover !== nextRollover) {
      const timestamp = getLatestRolloverTimestamp(
        now(), dependencies.rules.rolloverHour, dependencies.rules.rolloverMinute, dependencies.rules.rolloverTimeZone
      );
      if (!dependencies.setLastRolloverTimestamp(timestamp)) return;
      dependencies.saveState(dependencies.pushCloudState);
    }
    dependencies.verifyRules();
    dependencies.renderBoard();
  };

  const reset = (): void => {
    const previousRollover = `${dependencies.rules.rolloverHour}:${dependencies.rules.rolloverMinute}`;
    if (!dependencies.updateAssumptions(dependencies.defaultRules)) return;
    Object.assign(dependencies.rules, dependencies.defaultRules);
    dependencies.clearSavedRules();
    if (previousRollover !== `${dependencies.rules.rolloverHour}:${dependencies.rules.rolloverMinute}`) {
      const timestamp = getLatestRolloverTimestamp(
        now(), dependencies.rules.rolloverHour, dependencies.rules.rolloverMinute, dependencies.rules.rolloverTimeZone
      );
      if (!dependencies.setLastRolloverTimestamp(timestamp)) return;
      dependencies.saveState(dependencies.pushCloudState);
    }
    dependencies.verifyRules();
    dependencies.renderBoard();
  };

  return { getDailyRate, load, save, reset };
}


export interface PortfolioSyncSettingsControllerDependencies {
  requireAdmin(action: string): Promise<boolean>;
  setPortfolioSettings(settings: PortfolioSettings): boolean;
  pushCloudState(): Promise<boolean>;
  showToast(message: string, tone: 'success' | 'error'): void;
  translateText(message: string): string;
  renderBoard(): void;
  saveBrokerRules(values: BrokerRuleValues): void;
  resetBrokerRules(): void;
  saveApiKeys(secret: string): Promise<boolean>;
  setGatewaySecret(secret: string): void;
  pullCloudState(): Promise<boolean>;
  setQuoteRefreshInterval(intervalMs: number): number;
  notifyRefreshIntervalChanged(intervalMs: number): void;
  refreshNow(): Promise<unknown>;
}

export interface PortfolioSyncSettingsController {
  savePortfolioSettings(settings: PortfolioSettings): Promise<boolean>;
  resetPortfolioSettings(): Promise<boolean>;
  saveBrokerRules(values: BrokerRuleValues): Promise<boolean>;
  resetBrokerRules(): Promise<boolean>;
  saveApiKeys(secret: string): Promise<boolean>;
  changeRefreshInterval(intervalMs: number, refreshNow: boolean): Promise<number>;
}

/** Owns role-gated Settings mutations and their existing persistence side effects. */
export function createPortfolioSyncSettingsController(
  dependencies: PortfolioSyncSettingsControllerDependencies
): PortfolioSyncSettingsController {
  const savePortfolioSettings = async (settings: PortfolioSettings): Promise<boolean> => {
    if (!await dependencies.requireAdmin('change portfolio planning settings')) return false;
    if (!dependencies.setPortfolioSettings(normalizePortfolioSettings(settings))) {
      dependencies.showToast(dependencies.translateText('Portfolio settings could not be saved.'), 'error');
      return false;
    }
    void dependencies.pushCloudState();
    dependencies.showToast(dependencies.translateText('Portfolio settings saved.'), 'success');
    dependencies.renderBoard();
    return true;
  };

  const resetPortfolioSettings = async (): Promise<boolean> => {
    if (!await dependencies.requireAdmin('reset portfolio planning settings')) return false;
    if (!dependencies.setPortfolioSettings(DEFAULT_PORTFOLIO_SETTINGS)) {
      dependencies.showToast(dependencies.translateText('Portfolio settings could not be reset.'), 'error');
      return false;
    }
    void dependencies.pushCloudState();
    dependencies.showToast(dependencies.translateText('Portfolio settings restored to defaults.'), 'success');
    dependencies.renderBoard();
    return true;
  };

  const saveBrokerRules = async (values: BrokerRuleValues): Promise<boolean> => {
    if (!await dependencies.requireAdmin('change broker rules')) return false;
    dependencies.saveBrokerRules(values);
    return true;
  };

  const resetBrokerRules = async (): Promise<boolean> => {
    if (!await dependencies.requireAdmin('reset broker rules')) return false;
    dependencies.resetBrokerRules();
    return true;
  };

  const saveApiKeys = async (secret: string): Promise<boolean> => {
    if (!await dependencies.requireAdmin('change broker credentials')) return false;
    let saved = false;
    try {
      saved = await dependencies.saveApiKeys(secret);
      if (saved) {
        dependencies.setGatewaySecret(secret.trim());
        await dependencies.pullCloudState();
      }
    } catch (error) {
      dependencies.showToast(error instanceof Error ? error.message : String(error), 'error');
    }
    return saved;
  };

  const changeRefreshInterval = async (intervalMs: number, shouldRefreshNow: boolean): Promise<number> => {
    const normalized = dependencies.setQuoteRefreshInterval(intervalMs);
    dependencies.notifyRefreshIntervalChanged(normalized);
    if (shouldRefreshNow && normalized > 0) await dependencies.refreshNow();
    return normalized;
  };

  return {
    savePortfolioSettings,
    resetPortfolioSettings,
    saveBrokerRules,
    resetBrokerRules,
    saveApiKeys,
    changeRefreshInterval
  };
}


export interface PortfolioDataLoadingControllerDependencies {
  getRole: PortfolioDataLoadingRuntimeDependencies['getRole'];
  getSessionKey: PortfolioDataLoadingRuntimeDependencies['getSessionKey'];
  getActiveView: PortfolioDataLoadingRuntimeDependencies['getActiveView'];
  isVisible: PortfolioDataLoadingRuntimeDependencies['isVisible'];
  isWorkspaceReady: PortfolioDataLoadingRuntimeDependencies['isWorkspaceReady'];
  getQuoteRefreshInterval: PortfolioDataLoadingRuntimeDependencies['getQuoteRefreshInterval'];
  refreshAllLivePrices(force?: boolean): Promise<boolean>;
  refreshSupplementalPortfolioData(forceAccountRest?: boolean): Promise<boolean>;
  syncAdminClosedHistory(): Promise<boolean>;
  pullGuestPortfolioSnapshot(): Promise<boolean>;
  pushStateToCloud(forceImmediate: boolean, announceProgress: boolean): Promise<boolean>;
  logPageDataError(domain: string, error: unknown): void;
  logRefreshError(source: 'quotes' | 'supplemental' | 'state-sync' | 'history-sync' | 'page-refresh', error: unknown): void;
}

/** Assigns every scheduled resource to the same account/visibility readiness policy. */
export function createPortfolioDataLoadingController(
  dependencies: PortfolioDataLoadingControllerDependencies
): PortfolioDataLoadingRuntime {
  return createPortfolioDataLoadingRuntime({
    getRole: dependencies.getRole,
    getSessionKey: dependencies.getSessionKey,
    getActiveView: dependencies.getActiveView,
    isVisible: dependencies.isVisible,
    isWorkspaceReady: dependencies.isWorkspaceReady,
    getQuoteRefreshInterval: dependencies.getQuoteRefreshInterval,
    loaders: {
      quotes: (trigger) => dependencies.refreshAllLivePrices(trigger === 'startup' || trigger === 'refresh'),
      'broker-account': (trigger) => dependencies.refreshSupplementalPortfolioData(trigger === 'refresh'),
      'closed-history': () => dependencies.getRole() === 'admin'
        ? dependencies.syncAdminClosedHistory()
        : false,
      'guest-projection': () => dependencies.getRole() === 'guest'
        ? dependencies.pullGuestPortfolioSnapshot()
        : false,
      'portfolio-checkpoint': () => dependencies.getRole() === 'admin'
        ? dependencies.pushStateToCloud(true, false)
        : false
    },
    refreshQuotes: () => dependencies.refreshAllLivePrices(),
    refreshSupplemental: () => dependencies.refreshSupplementalPortfolioData(),
    syncState: () => dependencies.getRole() === 'admin'
      ? dependencies.pushStateToCloud(true, false)
      : undefined,
    syncHistory: () => dependencies.getRole() === 'admin'
      ? dependencies.syncAdminClosedHistory()
      : undefined,
    onPageDataError: (domain, error) => dependencies.logPageDataError(domain, error),
    onRefreshError: (source, error) => dependencies.logRefreshError(source, error)
  });
}

export interface PortfolioSyncApplicationControllerDependencies {
  manualSync: PortfolioSyncControllerDependencies;
  settings: PortfolioSyncSettingsControllerDependencies;
  requestPageData(view: string, trigger: PageDataTrigger, section?: PageDataSection): Promise<boolean>;
  pushCloudState(force?: boolean, immediate?: boolean): Promise<boolean>;
  syncCloudState(mode: 'push' | 'pull', options?: CloudPullOptions): Promise<boolean>;
  exportBackup(): Promise<void>;
  resetWorkspace(): Promise<void>;
  importBackup(file: File): Promise<void>;
}

/** Composes the role-scoped manual, settings and page-data operations exposed to the UI. */
export function createPortfolioSyncApplicationController(
  dependencies: PortfolioSyncApplicationControllerDependencies
): SyncController {
  const manualSync = createPortfolioSyncController(dependencies.manualSync);
  const settings = createPortfolioSyncSettingsController(dependencies.settings);
  return createSyncController({
    manualSync,
    requestPageData: dependencies.requestPageData,
    pushCloudState: dependencies.pushCloudState,
    syncCloudState: dependencies.syncCloudState,
    savePortfolioSettings: (value) => settings.savePortfolioSettings(value),
    resetPortfolioSettings: () => settings.resetPortfolioSettings(),
    saveBrokerRules: (value) => settings.saveBrokerRules(value),
    resetBrokerRules: () => settings.resetBrokerRules(),
    saveApiKeys: (secret) => settings.saveApiKeys(secret),
    changeRefreshInterval: (intervalMs, refreshNow) => settings.changeRefreshInterval(Number(intervalMs), refreshNow ?? false),
    exportBackup: dependencies.exportBackup,
    resetWorkspace: dependencies.resetWorkspace,
    importBackup: dependencies.importBackup
  });
}
