import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPwaSafeUpdateRuntime,
  PWA_SAFE_UPDATE_IDLE_MS,
  PWA_SAFE_UPDATE_RECHECK_MS,
  type PwaSafeUpdateEnvironment
} from './pwaSafeUpdateRuntime';

function createTestEnvironment() {
  let visible = true;
  let blocked = false;
  let onlyClient = true;
  let activityListener: (() => void) | null = null;
  let visibilityListener: (() => void) | null = null;
  const probe = vi.fn(async () => onlyClient);
  const activate = vi.fn(async () => true);
  const environment: PwaSafeUpdateEnvironment = {
    setInterval: (callback, delayMs) => globalThis.setInterval(callback, delayMs),
    clearInterval: (handle) => globalThis.clearInterval(handle),
    now: () => Date.now(),
    isVisible: () => visible,
    isInteractionBlocked: () => blocked,
    isOnlyAppClient: () => probe(),
    activate: () => activate(),
    addActivityListener: (listener) => { activityListener = listener; },
    removeActivityListener: (listener) => {
      if (activityListener === listener) activityListener = null;
    },
    addVisibilityChangeListener: (listener) => { visibilityListener = listener; },
    removeVisibilityChangeListener: (listener) => {
      if (visibilityListener === listener) visibilityListener = null;
    }
  };
  return {
    runtime: createPwaSafeUpdateRuntime(environment),
    activity: () => activityListener?.(),
    visibilityChanged: () => visibilityListener?.(),
    setVisible: (next: boolean) => { visible = next; },
    setBlocked: (next: boolean) => { blocked = next; },
    setOnlyClient: (next: boolean) => { onlyClient = next; },
    probe,
    activate
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('safe automatic PWA update activation', () => {
  it('applies an initialization update as soon as startup settles without the idle delay', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    test.runtime.markUpdateAvailable({ immediate: true });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(test.probe).not.toHaveBeenCalled();
    expect(test.activate).not.toHaveBeenCalled();

    test.runtime.markStartupReady();
    await flushPromises();
    expect(test.probe).toHaveBeenCalledTimes(1);
    expect(test.activate).toHaveBeenCalledTimes(1);
    test.runtime.dispose();
  });

  it('waits for 30 seconds without user activity after startup is ready', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    test.runtime.markStartupReady();
    test.runtime.markUpdateAvailable();
    test.activity();

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_IDLE_MS - 1);
    expect(test.probe).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(test.probe).toHaveBeenCalledTimes(1);
    expect(test.activate).toHaveBeenCalledTimes(1);
    test.runtime.dispose();
  });

  it('holds the update while an editor, dialog, or cloud write blocks activation', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    test.setBlocked(true);
    test.runtime.markStartupReady();
    test.runtime.markUpdateAvailable({ immediate: true });

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_IDLE_MS * 2);
    expect(test.probe).not.toHaveBeenCalled();
    expect(test.activate).not.toHaveBeenCalled();

    test.setBlocked(false);
    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_RECHECK_MS);
    expect(test.activate).toHaveBeenCalledTimes(1);
    test.runtime.dispose();
  });

  it('keeps the update staged while another app tab is open and applies after it closes', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    test.setOnlyClient(false);
    test.runtime.markStartupReady();
    test.runtime.markUpdateAvailable({ immediate: true });

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_IDLE_MS);
    expect(test.probe).toHaveBeenCalled();
    expect(test.activate).not.toHaveBeenCalled();

    test.setOnlyClient(true);
    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_RECHECK_MS);
    expect(test.activate).toHaveBeenCalledTimes(1);
    test.runtime.dispose();
  });

  it('does not activate in a hidden tab but retries immediately when it becomes visible', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    test.setVisible(false);
    test.runtime.markStartupReady();
    test.runtime.markUpdateAvailable({ immediate: true });

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_IDLE_MS * 2);
    expect(test.probe).not.toHaveBeenCalled();

    test.setVisible(true);
    test.visibilityChanged();
    await flushPromises();
    expect(test.probe).toHaveBeenCalledTimes(1);
    expect(test.activate).toHaveBeenCalledTimes(1);
    test.runtime.dispose();
  });

  it('cancels an immediate startup activation when activity occurs during the asynchronous single-tab probe', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    let resolveProbe: ((value: boolean) => void) | undefined;
    test.probe
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveProbe = resolve; }))
      .mockResolvedValue(true);
    test.runtime.markStartupReady();
    test.runtime.markUpdateAvailable({ immediate: true });

    await flushPromises();
    expect(test.probe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_RECHECK_MS);
    expect(test.probe).toHaveBeenCalledTimes(1);
    test.activity();
    resolveProbe?.(true);
    await flushPromises();
    expect(test.activate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_RECHECK_MS);
    expect(test.activate).toHaveBeenCalledTimes(1);
    test.runtime.dispose();
  });

  it('fails closed on probe errors and retries on the next safe check', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    test.probe
      .mockRejectedValueOnce(new Error('client probe unavailable'))
      .mockResolvedValue(true);
    test.runtime.markStartupReady();
    test.runtime.markUpdateAvailable();

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_IDLE_MS);
    expect(test.activate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_RECHECK_MS);
    expect(test.activate).toHaveBeenCalledTimes(1);
    test.runtime.dispose();
  });

  it('stops rechecking and unregisters listeners when disposed', async () => {
    vi.useFakeTimers();
    const test = createTestEnvironment();
    test.runtime.markStartupReady();
    test.runtime.markUpdateAvailable();
    test.runtime.dispose();

    await vi.advanceTimersByTimeAsync(PWA_SAFE_UPDATE_IDLE_MS * 2);
    expect(test.probe).not.toHaveBeenCalled();
    expect(test.activate).not.toHaveBeenCalled();
    test.visibilityChanged();
    test.activity();
  });
});
