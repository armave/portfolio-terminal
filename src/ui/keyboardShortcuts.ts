import type { AccountPermissions } from '../domain/accountPermissions';

export type DeskShortcutView =
  | 'COMBINED'
  | 'BALANCE'
  | 'CLOSED_HISTORY'
  | 'GUEST_HISTORY'
  | 'SETTINGS';

export type KeyboardShortcutPermissions = Pick<
  AccountPermissions,
  'canViewMarginDesk' | 'canViewClosedHistory' | 'canViewGuestTrancheHistory'
>;

export interface RegisterKeyboardShortcutsOptions {
  permissions: KeyboardShortcutPermissions;
  onNavigate: (view: DeskShortcutView) => void;
  document?: Document;
}

function getTargetDocument(target: EventTarget | null): Document | null {
  if (target) {
    const candidate = target as EventTarget & {
      nodeType?: number;
      ownerDocument?: Document | null;
      document?: Document;
    };
    if (candidate.nodeType === 9) return target as unknown as Document;
    if (candidate.ownerDocument) return candidate.ownerDocument;
    if (candidate.document?.querySelectorAll) return candidate.document;
  }

  return typeof document === 'undefined' ? null : document;
}

function getTargetElement(target: EventTarget | null): Element | null {
  if (!target) return null;
  const candidate = target as EventTarget & {
    tagName?: string;
    nodeType?: number;
    parentElement?: Element | null;
  };
  if (typeof candidate.tagName === 'string') return target as unknown as Element;
  return candidate.nodeType === 3 ? candidate.parentElement ?? null : null;
}

function isEditableElement(element: Element | null): boolean {
  for (let current = element; current; current = current.parentElement) {
    const tagName = current.tagName.toUpperCase();
    if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') return true;
    if (current.hasAttribute('contenteditable')) return true;
  }
  return false;
}

function isVisibleElement(element: Element): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (
      current.hasAttribute('hidden') ||
      current.getAttribute('aria-hidden') === 'true' ||
      current.classList.contains('hidden')
    ) {
      return false;
    }

    const style = current.ownerDocument?.defaultView?.getComputedStyle(current);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
      return false;
    }
  }
  return true;
}

/** True when a shortcut would interfere with text entry or an active modal. */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  const documentRef = getTargetDocument(target);
  const targetElement = getTargetElement(target);
  if (isEditableElement(targetElement) || isEditableElement(documentRef?.activeElement ?? null)) {
    return true;
  }

  if (!documentRef) return false;
  const openDialogs = documentRef.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]');
  return Array.from(openDialogs).some(isVisibleElement);
}

/** Resolve a numbered destination using the same role capabilities as desk navigation. */
export function resolveDeskShortcutView(
  key: string,
  permissions: KeyboardShortcutPermissions
): DeskShortcutView | null {
  switch (key) {
    case '1':
      return permissions.canViewMarginDesk ? 'COMBINED' : null;
    case '2':
      return 'BALANCE';
    case '3':
      if (permissions.canViewClosedHistory) return 'CLOSED_HISTORY';
      if (permissions.canViewGuestTrancheHistory) return 'GUEST_HISTORY';
      return null;
    case '4':
      return 'SETTINGS';
    default:
      return null;
  }
}

/** Register app-wide shortcuts and return the listener cleanup function. */
export function registerKeyboardShortcuts({
  permissions,
  onNavigate,
  document: providedDocument
}: RegisterKeyboardShortcutsOptions): () => void {
  const documentRef = providedDocument ?? (typeof document === 'undefined' ? null : document);
  if (!documentRef) return () => undefined;

  const handleKeyDown = (event: KeyboardEvent) => {
    if (isEditableShortcutTarget(event.target)) return;

    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const searchInput = Array.from(
        documentRef.querySelectorAll<HTMLInputElement>('input[type="search"]')
      ).find((input) => !input.disabled && isVisibleElement(input));
      if (!searchInput) return;

      event.preventDefault();
      searchInput.focus({ preventScroll: true });
      return;
    }

    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const view = resolveDeskShortcutView(event.key, permissions);
    if (!view) return;

    event.preventDefault();
    onNavigate(view);
  };

  documentRef.addEventListener('keydown', handleKeyDown);
  return () => documentRef.removeEventListener('keydown', handleKeyDown);
}
