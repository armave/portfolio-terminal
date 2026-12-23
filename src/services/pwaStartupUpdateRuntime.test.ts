import { describe, expect, it, vi } from 'vitest';
import {
  isPwaInitializationInProgress,
  preparePwaStartupUpdate,
  type PwaStartupUpdateEnvironment
} from './pwaStartupUpdateRuntime';

interface TestWorker {
  id: string;
}

function createEnvironment() {
  const worker: TestWorker = { id: 'waiting-worker' };
  let visible = true;
  let controlled = true;
  let waiting: TestWorker | null = worker;
  let current = true;
  let onlyClient = true;
  const isOnlyAppClient = vi.fn(async () => onlyClient);
  const activateWaitingUpdate = vi.fn(async () => undefined);
  const onError = vi.fn();
  const environment: PwaStartupUpdateEnvironment<TestWorker> = {
    isVisible: () => visible,
    hasController: () => controlled,
    getWaitingWorker: () => waiting,
    isWaitingWorkerCurrent: () => current && waiting === worker,
    isOnlyAppClient,
    activateWaitingUpdate,
    onError
  };
  return {
    environment,
    worker,
    isOnlyAppClient,
    activateWaitingUpdate,
    onError,
    setVisible: (value: boolean) => { visible = value; },
    setControlled: (value: boolean) => { controlled = value; },
    setWaiting: (value: TestWorker | null) => { waiting = value; },
    setCurrent: (value: boolean) => { current = value; },
    setOnlyClient: (value: boolean) => { onlyClient = value; }
  };
}

describe('PWA startup update classification', () => {
  it('keeps a slow first service-worker update check inside initialization', () => {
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

  it('waits for both shell and initial workspace sync to settle', () => {
describe('PWA startup update gate', () => {
  it('activates an already-staged worker without waiting for network update discovery', async () => {
    const test = createEnvironment();

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(true);
    expect(test.isOnlyAppClient).toHaveBeenCalledWith(test.worker);
    expect(test.activateWaitingUpdate).toHaveBeenCalledTimes(1);
  });

  it('continues startup immediately when no worker is already staged', async () => {
    const test = createEnvironment();
    test.setWaiting(null);

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(false);
    expect(test.isOnlyAppClient).not.toHaveBeenCalled();
    expect(test.activateWaitingUpdate).not.toHaveBeenCalled();
  });

  it('does not activate without a visible, already-controlled page', async () => {
    const hidden = createEnvironment();
    hidden.setVisible(false);
    await expect(preparePwaStartupUpdate(hidden.environment)).resolves.toBe(false);
    expect(hidden.isOnlyAppClient).not.toHaveBeenCalled();

    const uncontrolled = createEnvironment();
    uncontrolled.setControlled(false);
    await expect(preparePwaStartupUpdate(uncontrolled.environment)).resolves.toBe(false);
    expect(uncontrolled.isOnlyAppClient).not.toHaveBeenCalled();
  });

  it('continues startup when another app tab is open', async () => {
    const test = createEnvironment();
    test.setOnlyClient(false);

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(false);
    expect(test.activateWaitingUpdate).not.toHaveBeenCalled();
  });

  it('fails closed when the waiting worker changes during the client probe', async () => {
    const test = createEnvironment();
    test.isOnlyAppClient.mockImplementationOnce(async () => {
      test.setWaiting({ id: 'newer-worker' });
      return true;
    });

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(false);
    expect(test.activateWaitingUpdate).not.toHaveBeenCalled();
  });

  it('continues startup and reports a failed client probe or activation', async () => {
    const probeFailure = createEnvironment();
    probeFailure.isOnlyAppClient.mockRejectedValueOnce(new Error('probe failed'));
    await expect(preparePwaStartupUpdate(probeFailure.environment)).resolves.toBe(false);
    expect(probeFailure.onError).toHaveBeenCalledTimes(1);
    expect(probeFailure.activateWaitingUpdate).not.toHaveBeenCalled();

    const activationFailure = createEnvironment();
    activationFailure.activateWaitingUpdate.mockRejectedValueOnce(new Error('activation failed'));
    await expect(preparePwaStartupUpdate(activationFailure.environment)).resolves.toBe(false);
    expect(activationFailure.onError).toHaveBeenCalledTimes(1);
  });

});
