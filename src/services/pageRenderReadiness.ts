export const DEFAULT_PAGE_RENDER_READINESS_TIMEOUT_MS = 12_000;

export interface PageRenderReadinessOptions {
  document: Document;
  getRoot: () => Element | null;
  onReady: () => void;
  /** Maximum time the full-screen startup overlay may wait for the first active-desk render. */
  timeoutMs?: number;
  /** Diagnostic hook when the active desk has not rendered meaningful content by the deadline. */
  onTimeout?: () => void;
}

/** Resolve the outer container whose visible contents define each initial page. */
export function resolveActivePageRootId(activeView: string): string {
  switch (activeView) {
    case 'BALANCE':
    case 'CASH_CUSHION':
      return 'cashCushionContainer';
    case 'CLOSED_HISTORY':
      return 'closedHistoryContainer';
    case 'GUEST_HISTORY':
      return 'guestHistoryContainer';
    case 'SETTINGS':
      return 'settings';
    default:
      // Combined and per-ticker Margin desks share the same page container.
      return 'mainDeskContainer';
  }
}

/**
 * A desk is usable when it has mounted real page content. A Suspense fallback
 * used only while a lazy desk chunk downloads is not page readiness; the
 * existing bounded timeout remains the final recovery path.
 */
export function isPageRenderReady(
  root: Pick<Element, 'textContent'> & { querySelector?: (selectors: string) => Element | null }
): boolean {
  const renderedText = root.textContent?.trim();
  if (!renderedText) return false;
  const loadingFallback = root.querySelector?.('[data-desk-loading="true"]');
  if (loadingFallback && renderedText === loadingFallback.textContent?.trim()) return false;
  return true;
}

/**
 * Wait for the active desk to mount content, not for every optional resource
 * beneath it. A missing root is observed through the app mount until it appears;
 * once present, observation is narrowed to that desk. Checks are mutation-driven
 * (plus one initial paint frame), never a requestAnimationFrame polling loop.
 *
 * The disposer is owned by the caller's active-page effect. It prevents a stale
 * observer from releasing startup after navigation or component teardown.
 */
export function watchPageRenderReadiness(
  options: PageRenderReadinessOptions
): () => void {
  const { document: documentRef, getRoot, onReady } = options;
  const windowRef = documentRef.defaultView;
  const appRoot = documentRef.getElementById('root') ??
    documentRef.body ??
    documentRef.documentElement;

  if (
    !windowRef ||
    !appRoot ||
    typeof windowRef.requestAnimationFrame !== 'function' ||
    typeof windowRef.MutationObserver !== 'function'
  ) {
    onReady();
    return () => undefined;
  }

  const browserWindow = windowRef;
  let disposed = false;
  let frameId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let hasObservedRoot = false;
  let observedRoot: Element | null = null;

  const observer = new browserWindow.MutationObserver(() => {
    if (disposed) return;
    observeActiveRoot(getRoot());
    scheduleCheck();
  });

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;

    if (frameId !== null) browserWindow.cancelAnimationFrame(frameId);
    frameId = null;

    if (timeoutId !== null) clearTimeout(timeoutId);
    timeoutId = null;

    observer.disconnect();
  };

  const observeActiveRoot = (root: Element | null): void => {
    if (hasObservedRoot && root === observedRoot) return;

    if (hasObservedRoot) {
      observer.disconnect();
    } else {
      hasObservedRoot = true;
    }
    observedRoot = root;
    observer.observe(root ?? appRoot, {
      childList: true,
      subtree: true,
      characterData: true
    });
  };

  const checkReadiness = (): void => {
    frameId = null;
    if (disposed) return;

    const root = getRoot();
    observeActiveRoot(root);
    if (!root || !isPageRenderReady(root)) return;

    // The page content is already in the DOM; one paint boundary lets the
    // browser render it before the overlay is removed in the same frame.
    cleanup();
    onReady();
  };

  function scheduleCheck(): void {
    if (disposed || frameId !== null) return;
    frameId = browserWindow.requestAnimationFrame(checkReadiness);
  }

  const readinessTimeoutMs = options.timeoutMs ?? DEFAULT_PAGE_RENDER_READINESS_TIMEOUT_MS;
  if (readinessTimeoutMs > 0) {
    timeoutId = setTimeout(() => {
      if (disposed) return;
      // Preserve a bounded recovery path if the active desk never mounts.
      // The page-level fallback remains responsible for its own loading/error UI.
      cleanup();
      try {
        options.onTimeout?.();
      } finally {
        onReady();
      }
    }, readinessTimeoutMs);
  }

  observeActiveRoot(getRoot());
  scheduleCheck();

  return cleanup;
}
