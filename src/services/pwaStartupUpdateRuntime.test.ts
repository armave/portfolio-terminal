import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  preparePwaStartupUpdate,
  PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS,
  waitForPwaStartupUpdateCheck,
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
  const waitForInitialCheck = vi.fn(async () => true);
  const isOnlyAppClient = vi.fn(async () => onlyClient);
  const activateWaitingUpdate = vi.fn(async () => undefined);
  const onError = vi.fn();
  const environment: PwaStartupUpdateEnvironment<TestWorker> = {
    waitForInitialCheck,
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
    waitForInitialCheck,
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PWA startup update gate', () => {
  it('waits for the initial registration check and activates before app startup', async () => {
    const test = createEnvironment();
    const check = deferred<void>();
    test.waitForInitialCheck.mockImplementation(() => check.promise.then(() => true));
    const result = preparePwaStartupUpdate(test.environment);

    expect(test.waitForInitialCheck).toHaveBeenCalledWith(PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS);
    expect(test.isOnlyAppClient).not.toHaveBeenCalled();
    check.resolve(undefined);
    await expect(result).resolves.toBe(true);
    expect(test.isOnlyAppClient).toHaveBeenCalledWith(test.worker);
    expect(test.activateWaitingUpdate).toHaveBeenCalledTimes(1);
  });

  it('can apply an already-waiting update when the initial check reaches its timeout', async () => {
    const test = createEnvironment();
    test.waitForInitialCheck.mockResolvedValue(false);

    await expect(preparePwaStartupUpdate(test.environment)).resolves.toBe(true);
    expect(test.activateWaitingUpdate).toHaveBeenCalledTimes(1);
  });

  it('continues startup when no update is waiting', async () => {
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

  it('resolves the initial check as incomplete when the check fails or exceeds its deadline', async () => {
    await expect(waitForPwaStartupUpdateCheck(Promise.reject(new Error('offline')))).resolves.toBe(false);

    vi.useFakeTimers();
    const pending = waitForPwaStartupUpdateCheck(new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS);
    await expect(pending).resolves.toBe(false);
  });

  it('resolves the initial check as complete and cancels its timeout', async () => {
    vi.useFakeTimers();
    const pending = waitForPwaStartupUpdateCheck(Promise.resolve());
    await expect(pending).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
