import { addUiEventListener, removeUiEventListener } from '../ui/uiEventBus';
import { logSafeDiagnostic } from './safeDiagnostics';

export type StartupAccountRole = 'admin' | 'guest' | null;
export type StartupIntervalHandle = ReturnType<typeof setInterval>;

export interface PortfolioStartupLifecycleDependencies {
  getAccountRole: () => StartupAccountRole;
  isDocumentVisible: () => boolean;
  applyOvernightRollover: () => void;
  refreshOnVisibilityChange: () => void;
  setStartupState: (visible: boolean, failed: boolean) => void;
  retryStartup: () => Promise<unknown> | void;
  continueStartupOffline: () => Promise<unknown> | void;
  repairBrowserAppCache: () => Promise<unknown> | void;
  addVisibilityChangeListener: (listener: () => void) => () => void;
  scheduleInterval: (callback: () => void, delayMs: number) => StartupIntervalHandle;
  clearScheduledInterval: (handle: StartupIntervalHandle) => void;
}

export interface PortfolioStartupLifecycleRuntime {
  configureAdminRollover: (enabled: boolean) => void;
  retryStartup: () => void;
  continueOffline: () => void;
  repairBrowserCache: () => Promise<void>;
  bind: () => () => void;
}

/**
 * Owns browser lifecycle bindings and the administrator-only rollover timer.
 * App initialization, session hydration, and rollover accounting remain
 * injected application responsibilities.
 */
export function createPortfolioStartupLifecycleRuntime(
  dependencies: PortfolioStartupLifecycleDependencies
): PortfolioStartupLifecycleRuntime {
  let rolloverTimer: StartupIntervalHandle | null = null;
  let isBound = false;

  const configureAdminRollover = (enabled: boolean): void => {
    if (rolloverTimer !== null) {
      dependencies.clearScheduledInterval(rolloverTimer);
      rolloverTimer = null;
    }
    if (!enabled) return;

    rolloverTimer = dependencies.scheduleInterval(() => {
      if (dependencies.getAccountRole() !== 'admin' || !dependencies.isDocumentVisible()) return;
      dependencies.applyOvernightRollover();
    }, 60 * 1000);
  };

  const handleVisibilityChange = (): void => {
    if (!dependencies.isDocumentVisible()) return;
    if (dependencies.getAccountRole() === 'admin') dependencies.applyOvernightRollover();
    dependencies.refreshOnVisibilityChange();
  };

  const retryStartup = (): void => {
    dependencies.setStartupState(true, false);
    void Promise.resolve(dependencies.retryStartup()).catch((error) => {
      logSafeDiagnostic('error', 'startup', error);
      dependencies.setStartupState(true, true);
    });
  };

  const continueOffline = (): void => {
    dependencies.setStartupState(true, false);
    void Promise.resolve(dependencies.continueStartupOffline()).catch((error) => {
      logSafeDiagnostic('error', 'startup', error);
      dependencies.setStartupState(true, true);
    });
  };

  const repairBrowserCache = async (): Promise<void> => {
    try {
      await dependencies.repairBrowserAppCache();
    } catch (error) {
      logSafeDiagnostic('error', 'startup', error);
      dependencies.setStartupState(true, true);
    }
  };

  // Backward-compatible event adapters; the shell calls the typed methods directly.
  const handleStartupRetry = (): void => retryStartup();
  const handleStartupOffline = (): void => continueOffline();
  const handleStartupRepair = (): void => { void repairBrowserCache().catch(() => undefined); };

  const bind = (): (() => void) => {
    if (isBound) return () => undefined;
    isBound = true;
    const removeVisibilityListener = dependencies.addVisibilityChangeListener(handleVisibilityChange);
    addUiEventListener('app:startup-retry', handleStartupRetry);
    addUiEventListener('app:startup-offline', handleStartupOffline);
    addUiEventListener('app:startup-repair', handleStartupRepair);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      isBound = false;
      removeVisibilityListener();
      removeUiEventListener('app:startup-retry', handleStartupRetry);
      removeUiEventListener('app:startup-offline', handleStartupOffline);
      removeUiEventListener('app:startup-repair', handleStartupRepair);
      configureAdminRollover(false);
    };
  };

  return { configureAdminRollover, retryStartup, continueOffline, repairBrowserCache, bind };
}
