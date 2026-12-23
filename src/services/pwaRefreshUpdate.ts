export const PWA_REFRESH_CLIENT_QUERY = 'PORTFOLIO_TERMINAL_QUERY_APP_CLIENTS';
export const PWA_REFRESH_CLIENT_QUERY_RESULT = 'PORTFOLIO_TERMINAL_APP_CLIENT_COUNT';
export const PWA_UPDATE_CLIENT_READINESS_QUERY = 'PORTFOLIO_TERMINAL_QUERY_UPDATE_READINESS';
export const PWA_UPDATE_CLIENT_READINESS_RESULT = 'PORTFOLIO_TERMINAL_UPDATE_READINESS_RESULT';
export const PWA_UPDATE_CLIENT_READINESS_REQUEST = 'PORTFOLIO_TERMINAL_CAN_RELOAD';
export const PWA_UPDATE_CLIENT_READINESS_RESPONSE = 'PORTFOLIO_TERMINAL_RELOAD_READINESS';

/** PerformanceNavigationTiming reports "reload" for browser-initiated page refreshes. */
export function isPageRefreshNavigation(navigationType: string | undefined): boolean {
  return navigationType === 'reload';
}

/**
 * Ask the waiting worker to coordinate a safe reload across every app tab.
 * The requesting tab has already passed its own safety gate; every other tab
 * must confirm that it has settled, has no active edit/dialog/cloud write, and
 * has been idle for 30 seconds. Missing or malformed responses fail closed.
 */
export function areAllOpenAppClientsSafeToReload(
  waitingWorker: { postMessage: (message: unknown, transfer: Transferable[]) => void },
  timeoutMs = 2_000
): Promise<boolean> {
  if (typeof MessageChannel === 'undefined') return Promise.resolve(false);

  let channel: MessageChannel;
  try {
    channel = new MessageChannel();
  } catch {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    let settled = false;
    const timeout = globalThis.setTimeout(() => finish(false), timeoutMs);
    const finish = (safeToReload: boolean): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timeout);
      channel.port1.close();
      channel.port2.close();
      resolve(safeToReload);
    };

    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as {
        type?: unknown;
        safeToReload?: unknown;
        clientCount?: unknown;
      } | null;
      if (
        data?.type !== PWA_UPDATE_CLIENT_READINESS_RESULT ||
        typeof data.safeToReload !== 'boolean' ||
        !Number.isSafeInteger(data.clientCount) ||
        Number(data.clientCount) < 1
      ) return;
      finish(data.safeToReload);
    };

    try {
      waitingWorker.postMessage(
        { type: PWA_UPDATE_CLIENT_READINESS_QUERY },
        [channel.port2]
      );
    } catch {
      finish(false);
    }
  });
}
