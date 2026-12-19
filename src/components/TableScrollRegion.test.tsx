import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeScrollOverflow, type ScrollOverflowState } from './TableScrollRegion';

type Listener = EventListenerOrEventListenerObject;

interface ScrollMetrics {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}

function invokeListener(listeners: Map<string, Listener>, eventName: string): void {
  const listener = listeners.get(eventName);
  if (typeof listener === 'function') {
    listener(new Event(eventName));
  } else {
    listener?.handleEvent(new Event(eventName));
  }
}

function createScrollRegion(children: Element[] = []) {
  const metrics: ScrollMetrics = {
    scrollLeft: 0,
    clientWidth: 100,
    scrollWidth: 300
  };
  const scrollListeners = new Map<string, Listener>();
  const resizeListeners = new Map<string, Listener>();
  let scrollListenerOptions: boolean | AddEventListenerOptions | undefined;

  const view = {
    addEventListener: vi.fn((eventName: string, listener: Listener) => {
      resizeListeners.set(eventName, listener);
    }),
    removeEventListener: vi.fn((eventName: string) => {
      resizeListeners.delete(eventName);
    })
  } as unknown as Window;

  const element = {
    get scrollLeft() { return metrics.scrollLeft; },
    get clientWidth() { return metrics.clientWidth; },
    get scrollWidth() { return metrics.scrollWidth; },
    children,
    ownerDocument: { defaultView: view },
    addEventListener: vi.fn((
      eventName: string,
      listener: Listener,
      options?: boolean | AddEventListenerOptions
    ) => {
      scrollListeners.set(eventName, listener);
      if (eventName === 'scroll') scrollListenerOptions = options;
    }),
    removeEventListener: vi.fn((eventName: string) => {
      scrollListeners.delete(eventName);
    })
  } as unknown as HTMLDivElement;

  return {
    element,
    metrics,
    scrollListenerOptions: () => scrollListenerOptions,
    fireScroll: () => invokeListener(scrollListeners, 'scroll'),
    fireResize: () => invokeListener(resizeListeners, 'resize'),
    view
  };
}

class TestResizeObserver {
  static instances: TestResizeObserver[] = [];

  readonly observed: Element[] = [];
  disconnected = false;

  constructor(private readonly callback: ResizeObserverCallback) {
    TestResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.observed.push(target);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  TestResizeObserver.instances = [];
});

describe('TableScrollRegion overflow tracking', () => {
  it('updates left and right edge state on passive scroll events', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { element, metrics, scrollListenerOptions, fireScroll } = createScrollRegion();
    const updates: ScrollOverflowState[] = [];

    const cleanup = observeScrollOverflow(element, (state) => updates.push(state));

    expect(updates.at(-1)).toEqual({ canScrollLeft: false, canScrollRight: true });
    expect(scrollListenerOptions()).toEqual({ passive: true });

    metrics.scrollLeft = 20;
    fireScroll();
    expect(updates.at(-1)).toEqual({ canScrollLeft: true, canScrollRight: true });

    metrics.scrollLeft = 199;
    fireScroll();
    expect(updates.at(-1)).toEqual({ canScrollLeft: true, canScrollRight: false });

    cleanup();
    expect(element.removeEventListener).toHaveBeenCalledWith('scroll', expect.any(Function));
  });

  it('recalculates edge state when the region or its table content is resized', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    const content = {} as Element;
    const { element, metrics } = createScrollRegion([content]);
    const updates: ScrollOverflowState[] = [];

    const cleanup = observeScrollOverflow(element, (state) => updates.push(state));
    const observer = TestResizeObserver.instances[0];

    expect(observer.observed).toEqual([element, content]);
    expect(updates.at(-1)).toEqual({ canScrollLeft: false, canScrollRight: true });

    metrics.clientWidth = 300;
    observer.trigger();
    expect(updates.at(-1)).toEqual({ canScrollLeft: false, canScrollRight: false });

    metrics.clientWidth = 100;
    metrics.scrollLeft = 20;
    observer.trigger();
    expect(updates.at(-1)).toEqual({ canScrollLeft: true, canScrollRight: true });

    cleanup();
    expect(observer.disconnected).toBe(true);
  });

  it('falls back to a window resize listener when ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { element, metrics, fireResize, view } = createScrollRegion();
    const updates: ScrollOverflowState[] = [];

    const cleanup = observeScrollOverflow(element, (state) => updates.push(state));

    expect(view.addEventListener).toHaveBeenCalledWith(
      'resize',
      expect.any(Function),
      { passive: true }
    );

    metrics.clientWidth = 300;
    fireResize();
    expect(updates.at(-1)).toEqual({ canScrollLeft: false, canScrollRight: false });

    cleanup();
    expect(view.removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
  });
});
