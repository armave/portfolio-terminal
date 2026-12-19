export const PWA_SAFE_UPDATE_IDLE_MS = 30_000;
export const PWA_SAFE_UPDATE_RECHECK_MS = 10_000;

type IntervalHandle = ReturnType<typeof globalThis.setInterval>;

export interface PwaSafeUpdateEnvironment {
  setInterval: (callback: () => void, delayMs: number) => IntervalHandle;
  clearInterval: (handle: IntervalHandle) => void;
  now: () => number;
  isVisible: () => boolean;
  isInteractionBlocked: () => boolean;
  isOnlyAppClient: () => Promise<boolean>;
  activate: () => Promise<boolean>;
  addActivityListener: (listener: () => void) => void;
  removeActivityListener: (listener: () => void) => void;
  addVisibilityChangeListener: (listener: () => void) => void;
  removeVisibilityChangeListener: (listener: () => void) => void;
}

export interface PwaSafeUpdateRuntime {
  markUpdateAvailable: (options?: { immediate?: boolean }) => void;
  markStartupReady: () => void;
  dispose: () => void;
}

/**
 * Activates a staged worker only after startup has settled, the current tab has
 * been idle long enough, no editing/dialog/cloud-write interaction is active,
 * and the worker confirms this is the only open app client. All probe failures
 * fail closed and are retried while the staged update remains available.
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

  const canApply = (): boolean => {
    if (!updateAvailable || !startupReady || applied || disposed) return false;
    try {
      return environment.isVisible() &&
        !environment.isInteractionBlocked() &&
        (applyImmediately || environment.now() - lastActivityAt >= PWA_SAFE_UPDATE_IDLE_MS);
    } catch {
      return false;
    }
  };

  const tryApply = async (): Promise<void> => {
    if (applying || !canApply()) return;
    applying = true;
    const activityRevisionAtProbeStart = activityRevision;
    try {
      const isOnlyClient = await environment.isOnlyAppClient();
      // Recheck after the asynchronous worker-client probe. A pointer/key event,
      // newly opened dialog, hidden tab, or cloud write must cancel this attempt.
      if (
        !isOnlyClient ||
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
    recheckHandle = environment.setInterval(() => {
      void tryApply();
    }, PWA_SAFE_UPDATE_RECHECK_MS);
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
