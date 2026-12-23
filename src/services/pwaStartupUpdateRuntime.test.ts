import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isPwaInitializationInProgress,
  preparePwaStartupUpdate,
  PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS,
  waitForInitialPwaUpdateCheck,
  type PwaStartupUpdateEnvironment
} from './pwaStartupUpdateRuntime';

afterEach(() => {
  vi.useRealTimers();
});

interface TestWorker {
  id: string;
}

function createEnvironment() {
  const worker: TestWorker = { id: 'waiting-worker' };
  let visible = true;
  let controlled = true;
  let canReload = true;
  let waiting: TestWorker | null = worker;
  let current = true;
  let allClientsSafe = true;
  const areAllAppClientsSafeToReload = vi.fn(async () => allClientsSafe);
  const activateWaitingUpdate = vi.fn(async () => undefined);
  const onError = vi.fn();
  const environment: PwaStartupUpdateEnvironment<TestWorker> = {
    isVisible: () => visible,
    hasController: () => controlled,
    canCurrentPageReload: () => canReload,
    getWaitingWorker: () => waiting,
    isWaitingWorkerCurrent: () => current && waiting === worker,
    areAllAppClientsSafeToReload,
    activateWaitingUpdate,
    onError
  };
  return {
    environment,
    worker,
    areAllAppClientsSafeToReload,
    activateWaitingUpdate,
    onError,
    setVisible: (value: boolean) => { visible = value; },
    setControlled: (value: boolean) => { controlled = value; },
    setCanReload: (value: boolean) => { canReload = value; },
    setWaiting: (value: TestWorker | null) => { waiting = value; },
    setCurrent: (value: boolean) => { current = value; },
    setAllClientsSafe: (value: boolean) => { allClientsSafe = value; }
  };
}

describe('bounded PWA startup update discovery', () => {
  it('proceeds immediately when the initial worker check settles', async () => {
    await expect(waitForInitialPwaUpdateCheck(Promise.resolve(), 100)).resolves.toBe(true);
  });

  it('does not block startup beyond the three-second initial-check budget', async () => {
    vi.useFakeTimers();
    let resolveCheck: (() => void) | undefined;
    const check = new Promise<void>((resolve) => { resolveCheck = resolve; });
    const waiting = waitForInitialPwaUpdateCheck(check, PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS);

    await vi.advanceTimersByTimeAsync(PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS);
    await expect(waiting).resolves.toBe(false);
    resolveCheck?.();
  });

  it('treats a rejected initial network check as settled instead of blocking startup', async () => {
    await expect(waitForInitialPwaUpdateCheck(Promise.reject(new Error('offline')), 100)).resolves.toBe(true);
  });
});

describe('PWA startup update classification', () => {
  it('keeps the initial update check inside initialization until it settles', () => {
    expect(isPwaInitializationInProgress({
      startupOverlayDismissed: true,
      initialWorkspaceSyncSettled: true,
      initialServiceWorkerUpdateCheckPending: true
    })).toBe(true);

    expect(isPwaInitializationInProgress({
      startupOverlayDismissed: true,
      initialWorkspaceSyncSettled: true,
      initialServiceWorkerUpdateCheckPending: false
    })).toBe(false);
  });

  it('keeps initialization active until the shell and workspace sync settle', () => {
    expect(isPwaInitializationInProgress({
      startupOverlayDismissed: false,
      initialWorkspaceSyncSettled: true,
      initialServiceWorkerUpdateCheckPending: false
    })).toBe(true);
    expect(isPwaInitializationInProgress({
      startupOverlayDismissed: true,
      initialWorkspaceSyncSettled: false,
      initialServiceWorkerUpdateCheckPending: false
    })).toBe(true);
  });
});

describe('PWA startup update gate', () => {
  it('activates an already-staged worker after peer tabs confirm that they are safe', async () => {
    const test = createEnvironment();

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(true);
    expect(test.areAllAppClientsSafeToReload).toHaveBeenCalledWith(test.worker);
    expect(test.activateWaitingUpdate).toHaveBeenCalledTimes(1);
  });

  it('continues startup immediately when no worker is staged', async () => {
    const test = createEnvironment();
    test.setWaiting(null);

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(false);
    expect(test.areAllAppClientsSafeToReload).not.toHaveBeenCalled();
    expect(test.activateWaitingUpdate).not.toHaveBeenCalled();
  });

  it('does not activate without a visible, controlled, locally safe page', async () => {
    const hidden = createEnvironment();
    hidden.setVisible(false);
    await expect(preparePwaStartupUpdate(hidden.environment)).resolves.toBe(false);
    expect(hidden.areAllAppClientsSafeToReload).not.toHaveBeenCalled();

    const uncontrolled = createEnvironment();
    uncontrolled.setControlled(false);
    await expect(preparePwaStartupUpdate(uncontrolled.environment)).resolves.toBe(false);
    expect(uncontrolled.areAllAppClientsSafeToReload).not.toHaveBeenCalled();

    const unsafe = createEnvironment();
    unsafe.setCanReload(false);
    await expect(preparePwaStartupUpdate(unsafe.environment)).resolves.toBe(false);
    expect(unsafe.areAllAppClientsSafeToReload).not.toHaveBeenCalled();
  });

  it('continues startup when any peer tab is not safe to reload', async () => {
    const test = createEnvironment();
    test.setAllClientsSafe(false);

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(false);
    expect(test.areAllAppClientsSafeToReload).toHaveBeenCalledOnce();
    expect(test.activateWaitingUpdate).not.toHaveBeenCalled();
  });

  it('fails closed when the waiting worker changes during the peer probe', async () => {
    const test = createEnvironment();
    test.areAllAppClientsSafeToReload.mockImplementationOnce(async () => {
      test.setWaiting({ id: 'newer-worker' });
      return true;
    });

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(false);
    expect(test.activateWaitingUpdate).not.toHaveBeenCalled();
  });

  it('continues startup and reports peer-probe or activation failures', async () => {
    const probeFailure = createEnvironment();
    probeFailure.areAllAppClientsSafeToReload.mockRejectedValueOnce(new Error('probe failed'));
    await expect(preparePwaStartupUpdate(probeFailure.environment)).resolves.toBe(false);
    expect(probeFailure.onError).toHaveBeenCalledTimes(1);
    expect(probeFailure.activateWaitingUpdate).not.toHaveBeenCalled();

    const activationFailure = createEnvironment();
    activationFailure.activateWaitingUpdate.mockRejectedValueOnce(new Error('activation failed'));
    await expect(preparePwaStartupUpdate(activationFailure.environment)).resolves.toBe(false);
    expect(activationFailure.onError).toHaveBeenCalledTimes(1);
  });
});
