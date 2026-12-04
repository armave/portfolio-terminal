export const PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS = 3_000;

export interface PwaStartupUpdateEnvironment<Worker extends object> {
  /** Wait for the first registration/update check, but never hold startup indefinitely. */
  waitForInitialCheck: (timeoutMs: number) => Promise<boolean>;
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
 * Bounds the initial service-worker update check. A failed or slow network must
 * not keep the startup overlay visible indefinitely.
 */
export function waitForPwaStartupUpdateCheck(
  check: Promise<unknown>,
  timeoutMs = PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof globalThis.setTimeout> | null = null;

    const finish = (completed: boolean): void => {
      if (settled) return;
      settled = true;
      if (timeout !== null) globalThis.clearTimeout(timeout);
      resolve(completed);
    };

    timeout = globalThis.setTimeout(() => finish(false), timeoutMs);
    void check.then(
      () => finish(true),
      () => finish(false)
    );
  });
}

/**
 * Applies a waiting update before application/authentication startup when it
 * can be done without disrupting another Portfolio Terminal tab. Any missing
 * registration, hidden page, extra tab, stale worker, or probe/activation error
 * falls back to normal app startup; the regular safe-update runtime keeps the
 * waiting worker staged and retries later.
 *
 * Returns true only after the activation request was accepted. In that case
 * the caller must not start the old app; controllerchange reloads the page.
 */
export async function preparePwaStartupUpdate<Worker extends object>(
  environment: PwaStartupUpdateEnvironment<Worker>
): Promise<boolean> {
  try {
    await environment.waitForInitialCheck(PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS);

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
