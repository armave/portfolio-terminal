import { useLayoutEffect, useRef } from 'preact/hooks';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])'
].join(', ');

const activeDialogStack: HTMLElement[] = [];

/** Registers a modal as the topmost keyboard owner and restores the previous layer on cleanup. */
export function registerActiveDialog(dialog: HTMLElement): () => void {
  const previousIndex = activeDialogStack.indexOf(dialog);
  if (previousIndex >= 0) activeDialogStack.splice(previousIndex, 1);
  activeDialogStack.push(dialog);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const index = activeDialogStack.lastIndexOf(dialog);
    if (index >= 0) activeDialogStack.splice(index, 1);
  };
}

export function isTopmostActiveDialog(dialog: HTMLElement): boolean {
  return activeDialogStack[activeDialogStack.length - 1] === dialog;
}

const isolatedBackgroundElements = new Map<HTMLElement, {
  count: number;
  inert: boolean;
  ariaHidden: string | null;
}>();

/**
 * Makes every element outside the dialog's ancestor path inert and unavailable
 * to assistive technology. The prior state is restored exactly when the dialog
 * closes; reference counts keep overlapping dialog effects from restoring a
 * background element while another active dialog still needs it isolated.
 */
export function isolateDialogBackground(dialog: HTMLElement): () => void {
  const body = dialog.ownerDocument?.body;
  const background: HTMLElement[] = [];
  let branch: HTMLElement = dialog;
  let parent = branch.parentElement;

  while (parent) {
    for (const sibling of Array.from(parent.children)) {
      if (sibling !== branch) background.push(sibling as HTMLElement);
    }
    if (parent === body) break;
    branch = parent;
    parent = parent.parentElement;
  }

  for (const element of background) {
    let state = isolatedBackgroundElements.get(element);
    if (!state) {
      state = {
        count: 0,
        inert: element.inert,
        ariaHidden: element.getAttribute('aria-hidden')
      };
      isolatedBackgroundElements.set(element, state);
    }
    state.count += 1;
    element.inert = true;
    element.setAttribute('aria-hidden', 'true');
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;

    for (const element of background) {
      const state = isolatedBackgroundElements.get(element);
      if (!state) continue;
      state.count -= 1;
      if (state.count > 0) continue;

      element.inert = state.inert;
      if (state.ariaHidden === null) element.removeAttribute('aria-hidden');
      else element.setAttribute('aria-hidden', state.ariaHidden);
      isolatedBackgroundElements.delete(element);
    }
  };
}

export function getDialogFocusableElements(dialog: Pick<HTMLElement, 'querySelectorAll'>): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest('[hidden], [inert], [aria-hidden="true"]'));
}

export function trapDialogTabKey(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
  dialog: HTMLElement,
  activeElement: Element | null
): boolean {
  if (event.key !== 'Tab') return false;

  const focusable = getDialogFocusableElements(dialog);
  if (!focusable.length) {
    event.preventDefault();
    dialog.focus();
    return true;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const focusIsOutside = !dialog.contains(activeElement);

  if (event.shiftKey && (activeElement === first || activeElement === dialog || focusIsOutside)) {
    event.preventDefault();
    last.focus();
    return true;
  }

  if (!event.shiftKey && (activeElement === last || activeElement === dialog || focusIsOutside)) {
    event.preventDefault();
    first.focus();
    return true;
  }

  return false;
}

interface DialogElementRef {
  current: HTMLElement | null;
}

export function resolveDialogRestoreTarget(
  explicitTarget: HTMLElement | null | undefined,
  activeElement: HTMLElement | null
): HTMLElement | null {
  return explicitTarget?.isConnected ? explicitTarget : activeElement;
}

/** Re-resolves the invoking control at close time in case its DOM node was replaced while the dialog was open. */
export function resolveDialogRestoreTargetOnClose(
  restoreFocusRef: DialogElementRef | undefined,
  previouslyFocused: HTMLElement | null
): HTMLElement | null {
  return resolveDialogRestoreTarget(restoreFocusRef?.current, previouslyFocused);
}

export function focusElementWithoutScrolling(element: HTMLElement | null | undefined): void {
  element?.focus({ preventScroll: true });
}

export function restoreScrollPositionImmediately(
  documentElement: Pick<HTMLElement, 'style'>,
  scrollTo: (x: number, y: number) => void,
  scrollX: number,
  scrollY: number
): void {
  const previousScrollBehavior = documentElement.style.scrollBehavior;
  // The app enables smooth scrolling globally; modal cleanup must restore the
  // exact offset synchronously rather than animating from the top of the page.
  documentElement.style.scrollBehavior = 'auto';
  try {
    scrollTo(scrollX, scrollY);
  } finally {
    documentElement.style.scrollBehavior = previousScrollBehavior;
  }
}


interface DialogScrollLockState {
  count: number;
  body: HTMLElement;
  documentElement: HTMLElement;
  view: Window;
  previousBodyStyles: {
    overflow: string;
    position: string;
    top: string;
    left: string;
    right: string;
    width: string;
  };
  previousDocumentOverflow: string;
  scrollX: number;
  scrollY: number;
}

const activeDialogScrollLocks = new WeakMap<Document, DialogScrollLockState>();

/**
 * Acquires a page scroll lock shared by every open dialog in the same document.
 * The original styles and scroll offset are restored only after the last dialog
 * releases its lock, including when dialogs unmount out of order.
 */
export function acquireDialogScrollLock(ownerDocument: Document): () => void {
  const view = ownerDocument.defaultView;
  const body = ownerDocument.body;
  const documentElement = ownerDocument.documentElement;

  if (!view || !body || !documentElement) return () => undefined;

  let state = activeDialogScrollLocks.get(ownerDocument);
  if (!state) {
    state = {
      count: 0,
      body,
      documentElement,
      view,
      previousBodyStyles: {
        overflow: body.style.overflow,
        position: body.style.position,
        top: body.style.top,
        left: body.style.left,
        right: body.style.right,
        width: body.style.width
      },
      previousDocumentOverflow: documentElement.style.overflow,
      scrollX: view.scrollX,
      scrollY: view.scrollY
    };
    activeDialogScrollLocks.set(ownerDocument, state);

    // A fixed body prevents touch scrolling behind the dialog on mobile Safari.
    documentElement.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    body.style.position = 'fixed';
    body.style.top = `-${state.scrollY}px`;
    body.style.left = `-${state.scrollX}px`;
    body.style.right = '0';
    body.style.width = '100%';
  }

  state.count += 1;
  let released = false;

  return () => {
    if (released) return;
    released = true;

    const activeState = activeDialogScrollLocks.get(ownerDocument);
    if (!activeState || activeState !== state) return;

    activeState.count -= 1;
    if (activeState.count > 0) return;

    activeState.body.style.overflow = activeState.previousBodyStyles.overflow;
    activeState.body.style.position = activeState.previousBodyStyles.position;
    activeState.body.style.top = activeState.previousBodyStyles.top;
    activeState.body.style.left = activeState.previousBodyStyles.left;
    activeState.body.style.right = activeState.previousBodyStyles.right;
    activeState.body.style.width = activeState.previousBodyStyles.width;
    activeState.documentElement.style.overflow = activeState.previousDocumentOverflow;
    activeDialogScrollLocks.delete(ownerDocument);
    restoreScrollPositionImmediately(
      activeState.documentElement,
      (x, y) => activeState.view.scrollTo(x, y),
      activeState.scrollX,
      activeState.scrollY
    );
  };
}

interface UseDialogFocusOptions {
  active?: boolean;
  initialFocusRef?: DialogElementRef;
  restoreFocusRef?: DialogElementRef;
  onEscape?: () => void;
}

/** Shared focus containment, initial focus, scroll locking, and focus restoration for modal dialogs. */
export function useDialogFocus(
  dialogRef: DialogElementRef,
  { active = true, initialFocusRef, restoreFocusRef, onEscape }: UseDialogFocusOptions = {}
): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  // Modal isolation must be applied before paint so the workspace never remains interactive behind a visible dialog.
  useLayoutEffect(() => {
    if (!active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const ownerDocument = dialog.ownerDocument;
    const activeElement = ownerDocument.activeElement instanceof HTMLElement ? ownerDocument.activeElement : null;
    const previousFocus = resolveDialogRestoreTarget(restoreFocusRef?.current, activeElement);
    const unregisterDialog = registerActiveDialog(dialog);
    const restoreDialogBackground = isolateDialogBackground(dialog);
    const releaseScrollLock = acquireDialogScrollLock(ownerDocument);

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostActiveDialog(dialog)) return;
      if (event.key === 'Escape' && onEscapeRef.current) {
        event.preventDefault();
        onEscapeRef.current();
        return;
      }
      trapDialogTabKey(event, dialog, ownerDocument.activeElement);
    };

    ownerDocument.addEventListener('keydown', onKeyDown);
    focusElementWithoutScrolling(initialFocusRef?.current ?? getDialogFocusableElements(dialog)[0] ?? dialog);

    return () => {
      ownerDocument.removeEventListener('keydown', onKeyDown);
      const wasTopmostDialog = isTopmostActiveDialog(dialog);
      unregisterDialog();
      restoreDialogBackground();
      releaseScrollLock();
      const restoreTarget = resolveDialogRestoreTargetOnClose(restoreFocusRef, previousFocus);
      if (wasTopmostDialog && restoreTarget?.isConnected) focusElementWithoutScrolling(restoreTarget);
    };
  }, [active, dialogRef, initialFocusRef, restoreFocusRef]);
}
