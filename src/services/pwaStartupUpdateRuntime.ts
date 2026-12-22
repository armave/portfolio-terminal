export function isPwaInitializationInProgress(input: {
  startupOverlayDismissed: boolean;
  initialWorkspaceSyncSettled: boolean;
  initialServiceWorkerUpdateCheckPending: boolean;
}): boolean {
  return !input.startupOverlayDismissed ||
    !input.initialWorkspaceSyncSettled ||
    input.initialServiceWorkerUpdateCheckPending;
}

export interface PwaStartupUpdateEnvironment<Worker extends object> {
  isVisible: () => boolean;
  hasController: () => boolean;
  getWaitingWorker: () => Worker | null;
  isWaitingWorkerCurrent: (worker: Worker) => boolean;
  isOnlyAppClient: (worker: Worker) => Promise<boolean>;
  /** Requests SKIP_WAITING; the existing controllerchange handler owns the reload. */
  activateWaitingUpdate: () => Promise<void>;
  onError?: (error: unknown) => void;
}

/**
 * Applies only a worker that is already staged when startup reaches this check.
 * It never waits for the registration's network update discovery: late workers
 * remain staged and the safe-update runtime applies them after workspace startup.
 * Hidden pages, extra tabs, stale workers, and probe/activation errors fail closed.
 *
 * Returns true only after the activation request was accepted. In that case
 * the caller must not start the old app; controllerchange reloads the page.
 */
export async function preparePwaStartupUpdate<Worker extends object>(
  environment: PwaStartupUpdateEnvironment<Worker>
): Promise<boolean> {
  try {
    const waitingWorker = environment.getWaitingWorker();
    if (
      !waitingWorker ||
      !environment.isVisible() ||
      !environment.hasController()
    ) return false;

    const onlyClient = await environment.isOnlyAppClient(waitingWorker);
    if (
      !onlyClient ||
      !environment.isVisible() ||
      !environment.hasController() ||
      !environment.isWaitingWorkerCurrent(waitingWorker)
    ) return false;

    await environment.activateWaitingUpdate();
    return true;
  } catch (error) {
    environment.onError?.(error);
    return false;
  }
}
