import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PAGE_RENDER_READINESS_TIMEOUT_MS,
  isPageRenderReady,
  resolveActivePageRootId,
  watchPageRenderReadiness
} from './pageRenderReadiness';

function createRoot(textContent = 'Portfolio workspace', loadingFallbackText?: string): Element {
  return {
    textContent,
    querySelector: vi.fn((selector: string) =>
      selector === '[data-desk-loading="true"]' && loadingFallbackText !== undefined
        ? { textContent: loadingFallbackText }
        : null
    )
  } as unknown as Element;
}

function createReadinessWatcherFixture() {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  const cancelledFrames: number[] = [];
  const observers: Array<{
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    callback: MutationCallback;
  }> = [];

  class TestMutationObserver {
    observe = vi.fn();
    disconnect = vi.fn();

    constructor(callback: MutationCallback) {
      observers.push({ observe: this.observe, disconnect: this.disconnect, callback });
    }
  }

  const appRoot = {} as Element;
  const browserWindow = {
    requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {
      const id = ++nextFrameId;
      frames.set(id, callback);
      return id;
    }),
    cancelAnimationFrame: vi.fn((id: number) => {
      cancelledFrames.push(id);
      frames.delete(id);
    }),
    MutationObserver: TestMutationObserver
  } as unknown as Window;
  const documentRef = {
    defaultView: browserWindow,
    getElementById: vi.fn(() => appRoot),
    body: appRoot,
    documentElement: appRoot,
    // Font loading is deliberately pending: it is not a startup requirement.
    fonts: {
      status: 'loading',
      ready: new Promise<void>(() => undefined)
    }
  } as unknown as Document;

  const flushFrame = (): void => {
    const next = frames.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (!next) throw new Error('No animation frame is queued.');
    frames.delete(next[0]);
    next[1](0);
  };

  const triggerMutation = (): void => {
    const observer = observers[observers.length - 1];
    observer?.callback([], observer as unknown as MutationObserver);
  };

  return { documentRef, frames, cancelledFrames, observers, flushFrame, triggerMutation, appRoot };
}

describe('page render readiness', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores a Suspense desk-loading fallback until real desk content renders', () => {
    expect(isPageRenderReady(createRoot('Preparing balance', 'Preparing balance'))).toBe(false);
    expect(isPageRenderReady(createRoot('Preparing balance 12.5% complete', 'Preparing balance'))).toBe(true);
    expect(isPageRenderReady(createRoot('Portfolio workspace'))).toBe(true);
    expect(isPageRenderReady(createRoot('  \n  '))).toBe(false);
    expect(isPageRenderReady(createRoot(''))).toBe(false);
  });

  it('does not wait for delayed optional content, images, fonts, or animations', () => {
    const fixture = createReadinessWatcherFixture();
    const root = {
      textContent: 'Portfolio workspace',
      querySelector: vi.fn(() => ({ busy: true })),
      querySelectorAll: vi.fn(() => [{ complete: false, loading: 'eager' }]),
      getAnimations: vi.fn(() => [{ playState: 'running' }])
    } as unknown as Element;
    const onReady = vi.fn();

    watchPageRenderReadiness({
      document: fixture.documentRef,
      getRoot: () => root,
      onReady
    });

    fixture.flushFrame();

    expect(onReady).toHaveBeenCalledTimes(1);
    expect((root.querySelector as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('[data-desk-loading="true"]');
    expect((root.querySelector as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((root.querySelectorAll as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((root.getAnimations as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(fixture.observers[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it('keeps startup blocked while essential active-page content is still empty', () => {
    const fixture = createReadinessWatcherFixture();
    let root = createRoot('   ');
    const onReady = vi.fn();

    watchPageRenderReadiness({
      document: fixture.documentRef,
      getRoot: () => root,
      onReady
    });

    fixture.flushFrame();
    expect(onReady).not.toHaveBeenCalled();
    expect(fixture.frames.size).toBe(0);

    (root as unknown as { textContent: string }).textContent = 'Balance';
    fixture.triggerMutation();
    expect(fixture.frames.size).toBe(1);
    fixture.flushFrame();
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('waits for a missing active-page root, then observes that page when it mounts', () => {
    const fixture = createReadinessWatcherFixture();
    let root: Element | null = null;
    const onReady = vi.fn();

    watchPageRenderReadiness({
      document: fixture.documentRef,
      getRoot: () => root,
      onReady
    });

    fixture.flushFrame();
    expect(onReady).not.toHaveBeenCalled();
    expect(fixture.observers[0]?.observe).toHaveBeenCalledWith(fixture.appRoot, {
      childList: true,
      subtree: true,
      characterData: true
    });

    root = createRoot('Settings');
    fixture.triggerMutation();

    expect(fixture.observers[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(fixture.observers[0]?.observe).toHaveBeenLastCalledWith(root, {
      childList: true,
      subtree: true,
      characterData: true
    });
    fixture.flushFrame();
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('releases through the hard deadline when the active-page root never appears', async () => {
    vi.useFakeTimers();
    const fixture = createReadinessWatcherFixture();
    const onReady = vi.fn();
    const onTimeout = vi.fn();

    watchPageRenderReadiness({
      document: fixture.documentRef,
      getRoot: () => null,
      onReady,
      onTimeout
    });

    expect(DEFAULT_PAGE_RENDER_READINESS_TIMEOUT_MS).toBe(12_000);
    fixture.flushFrame();
    expect(onReady).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DEFAULT_PAGE_RENDER_READINESS_TIMEOUT_MS);

    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(fixture.frames.size).toBe(0);
    expect(fixture.observers[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it('cancels the fallback deadline after the active desk becomes ready', async () => {
    vi.useFakeTimers();
    const fixture = createReadinessWatcherFixture();
    const onReady = vi.fn();

    watchPageRenderReadiness({
      document: fixture.documentRef,
      getRoot: () => createRoot(),
      onReady
    });

    fixture.flushFrame();
    expect(onReady).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_PAGE_RENDER_READINESS_TIMEOUT_MS);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('scopes mutation observation to the active page and does not poll while it is empty', () => {
    const fixture = createReadinessWatcherFixture();
    const root = createRoot(' ');
    const dispose = watchPageRenderReadiness({
      document: fixture.documentRef,
      getRoot: () => root,
      onReady: vi.fn()
    });

    expect(fixture.observers[0]?.observe).toHaveBeenCalledWith(root, {
      childList: true,
      subtree: true,
      characterData: true
    });
    const observerOptions = fixture.observers[0]?.observe.mock.calls[0]?.[1] as MutationObserverInit;
    expect(observerOptions.attributes).not.toBe(true);

    fixture.flushFrame();
    expect(fixture.frames.size).toBe(0);
    fixture.triggerMutation();
    expect(fixture.frames.size).toBe(1);

    dispose();
    expect(fixture.frames.size).toBe(0);
    expect(fixture.cancelledFrames).toHaveLength(1);
    expect(fixture.observers[0]?.disconnect).toHaveBeenCalled();
  });

  it('ignores an obsolete observer after navigation disposes the readiness check', () => {
    const fixture = createReadinessWatcherFixture();
    let root = createRoot(' ');
    const onReady = vi.fn();
    const dispose = watchPageRenderReadiness({
      document: fixture.documentRef,
      getRoot: () => root,
      onReady
    });

    fixture.flushFrame();
    dispose();
    root = createRoot('AAPL');
    fixture.triggerMutation();

    expect(onReady).not.toHaveBeenCalled();
    expect(fixture.frames.size).toBe(0);
    expect(fixture.observers[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it('selects the active page root for each supported destination', () => {
    expect(resolveActivePageRootId('COMBINED')).toBe('mainDeskContainer');
    expect(resolveActivePageRootId('AAPL')).toBe('mainDeskContainer');
    expect(resolveActivePageRootId('BALANCE')).toBe('cashCushionContainer');
    expect(resolveActivePageRootId('CASH_CUSHION')).toBe('cashCushionContainer');
    expect(resolveActivePageRootId('CLOSED_HISTORY')).toBe('closedHistoryContainer');
    expect(resolveActivePageRootId('GUEST_HISTORY')).toBe('guestHistoryContainer');
    expect(resolveActivePageRootId('SETTINGS')).toBe('settings');
  });
});
