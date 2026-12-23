export const PWA_SAFE_UPDATE_IDLE_MS = 30_000;
export const PWA_SAFE_UPDATE_RECHECK_MS = 10_000;

type IntervalHandle = ReturnType<typeof globalThis.setInterval>;

export interface PwaSafeUpdateEnvironment {
  setInterval: (callback: () => void, delayMs: number) => IntervalHandle;
  clearInterval: (handle: IntervalHandle) => void;
  now: () => number;
  isVisible: () => boolean;
  isInteractionBlocked: () => boolean;
  areAllAppClientsSafeToReload: () => Promise<boolean>;
  activate: () => Promise<boolean>;
  addActivityListener: (listener: () => void) => void;
  removeActivityListener: (listener: () => void) => void;
  addVisibilityChangeListener: (listener: () => void) => void;
  removeVisibilityChangeListener: (listener: () => void) => void;
}

export interface PwaSafeUpdateRuntime {
  markUpdateAvailable: (options?: { immediate?: boolean }) => void;
  markStartupReady: () => void;
  canSafelyReloadClient: () => boolean;
  dispose: () => void;
}

/**
 * Activates a staged worker when this page is safe and every other app tab
 * confirms that it has settled, has no active edit/dialog/cloud write, and has
 * been idle for 30 seconds. Probe failures are retried without losing the update.
 */
export function createPwaSafeUpdateRuntime(
  environment: PwaSafeUpdateEnvironment
): PwaSafeUpdateRuntime {
  let updateAvailable = false;
  let applyImmediately = false;
  let startupReady = false;
  let applying = false;
  let applied = false;
  let disposed = false;
  let lastActivityAt = environment.now();
  let activityRevision = 0;
  let recheckHandle: IntervalHandle | null = null;

  const isSafeLocally = (requireIdle: boolean): boolean => {
    if (!startupReady || applied || disposed) return false;
    try {
      return !environment.isInteractionBlocked() &&
        (!requireIdle || environment.now() - lastActivityAt >= PWA_SAFE_UPDATE_IDLE_MS);
    } catch {
      return false;
    }
  };

  const canApply = (): boolean => {
    if (!updateAvailable || !startupReady || applied || disposed) return false;
    try {
      return environment.isVisible() &&
        isSafeLocally(!applyImmediately);
    } catch {
      return false;
    }
  };

  const tryApply = async (): Promise<void> => {
    if (applying || !canApply()) return;
    applying = true;
    const activityRevisionAtProbeStart = activityRevision;
    try {
      const allClientsSafe = await environment.areAllAppClientsSafeToReload();
      if (
        !allClientsSafe ||
        activityRevision !== activityRevisionAtProbeStart ||
        !canApply()
      ) return;
      if (await environment.activate()) {
        applied = true;
        if (recheckHandle !== null) environment.clearInterval(recheckHandle);
        recheckHandle = null;
      }
    } catch {
      // Keep the staged worker and retry at the next safe recheck.
    } finally {
      applying = false;
    }
  };

  const handleActivity = (): void => {
    activityRevision += 1;
    lastActivityAt = environment.now();
  };

  const handleVisibilityChange = (): void => {
    if (environment.isVisible()) void tryApply();
  };

  const ensureRecheck = (): void => {
    if (recheckHandle !== null || disposed || applied) return;
    recheckHandle = environment.setInterval(() => { void tryApply(); }, PWA_SAFE_UPDATE_RECHECK_MS);
  };

  environment.addActivityListener(handleActivity);
  environment.addVisibilityChangeListener(handleVisibilityChange);

  return {
    markUpdateAvailable: (options) => {
      if (disposed || applied) return;
      updateAvailable = true;
      if (options?.immediate === true) applyImmediately = true;
      ensureRecheck();
      void tryApply();
    },
    markStartupReady: () => {
      if (disposed || applied) return;
      startupReady = true;
      void tryApply();
    },
    canSafelyReloadClient: () => isSafeLocally(true),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (recheckHandle !== null) environment.clearInterval(recheckHandle);
      recheckHandle = null;
      environment.removeActivityListener(handleActivity);
      environment.removeVisibilityChangeListener(handleVisibilityChange);
    }
  };
}
