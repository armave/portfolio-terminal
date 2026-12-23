export const PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS = 3_000;

export function isPwaInitializationInProgress(input: {
  startupOverlayDismissed: boolean;
  initialWorkspaceSyncSettled: boolean;
  initialServiceWorkerUpdateCheckPending: boolean;
}): boolean {
  return !input.startupOverlayDismissed ||
    !input.initialWorkspaceSyncSettled ||
    input.initialServiceWorkerUpdateCheckPending;
}

/** Bound initial worker discovery so offline/slow registration cannot stall startup. */
export async function waitForInitialPwaUpdateCheck(
  check: Promise<unknown>,
  timeoutMs = PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS
): Promise<boolean> {
  const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? timeoutMs
    : PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS;
  let timeoutHandle: ReturnType<typeof globalThis.setTimeout> | undefined;
  const completed = Promise.resolve(check).then(() => true, () => true);
  const timedOut = new Promise<boolean>((resolve) => {
    timeoutHandle = globalThis.setTimeout(() => resolve(false), boundedTimeoutMs);
  });
  const finishedInTime = await Promise.race([completed, timedOut]);
  if (timeoutHandle !== undefined) globalThis.clearTimeout(timeoutHandle);
  return finishedInTime;
}

export interface PwaStartupUpdateEnvironment<Worker extends object> {
  isVisible: () => boolean;
  hasController: () => boolean;
  canCurrentPageReload: () => boolean;
  getWaitingWorker: () => Worker | null;
  isWaitingWorkerCurrent: (worker: Worker) => boolean;
  areAllAppClientsSafeToReload: (worker: Worker) => Promise<boolean>;
  /** Requests SKIP_WAITING; the existing controllerchange handler owns the reload. */
  activateWaitingUpdate: () => Promise<void>;
  onError?: (error: unknown) => void;
}

/**
 * Applies a worker already staged by the bounded initial update check.
 * Every other open app tab must confirm that it can safely reload.
 */
export async function preparePwaStartupUpdate<Worker extends object>(
  environment: PwaStartupUpdateEnvironment<Worker>
): Promise<boolean> {
  try {
    const waitingWorker = environment.getWaitingWorker();
    if (
      !waitingWorker ||
      !environment.isVisible() ||
      !environment.hasController() ||
      !environment.canCurrentPageReload()
    ) return false;

    const allClientsSafe = await environment.areAllAppClientsSafeToReload(waitingWorker);
    if (
      !allClientsSafe ||
      !environment.isVisible() ||
      !environment.hasController() ||
      !environment.canCurrentPageReload() ||
      !environment.isWaitingWorkerCurrent(waitingWorker)
    ) return false;

    await environment.activateWaitingUpdate();
    return true;
  } catch (error) {
    environment.onError?.(error);
    return false;
  }
}
