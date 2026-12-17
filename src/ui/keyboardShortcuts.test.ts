import { describe, expect, it } from 'vitest';
import {
  isEditableShortcutTarget,
  registerKeyboardShortcuts,
  type KeyboardShortcutPermissions
} from './keyboardShortcuts';

class TestDocument extends EventTarget {
  readonly nodeType = 9;
  activeElement: TestElement | null = null;
  searchInputs: TestElement[] = [];
  dialogs: TestElement[] = [];

  querySelectorAll(selector: string): NodeListOf<Element> {
    if (selector === 'input[type="search"]') {
      return this.searchInputs as unknown as NodeListOf<Element>;
    }
    if (selector.includes('[role="dialog"]') || selector.includes('[aria-modal="true"]')) {
      return this.dialogs as unknown as NodeListOf<Element>;
    }
    return [] as unknown as NodeListOf<Element>;
  }
}

class TestElement extends EventTarget {
  readonly tagName: string;
  readonly ownerDocument: Document;
  readonly classList = { contains: (name: string) => this.classes.has(name) };
  readonly classes: Set<string>;
  readonly attributes: Map<string, string>;
  parentElement: TestElement | null;
  disabled: boolean;
  focusCount = 0;

  constructor(
    ownerDocument: TestDocument,
    tagName: string,
    attributes: Record<string, string> = {},
    classes: string[] = [],
    parentElement: TestElement | null = null
  ) {
    super();
    this.ownerDocument = ownerDocument as unknown as Document;
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map(Object.entries(attributes));
    this.classes = new Set(classes);
    this.parentElement = parentElement;
    this.disabled = this.attributes.has('disabled');
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  focus(): void {
    this.focusCount += 1;
    (this.ownerDocument as unknown as TestDocument).activeElement = this;
  }
}

function dispatchKey(
  documentRef: TestDocument,
  key: string,
  modifiers: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}
): KeyboardEvent {
  const event = new Event('keydown', { cancelable: true });
  Object.defineProperties(event, {
    key: { value: key },
    altKey: { value: modifiers.altKey === true },
    ctrlKey: { value: modifiers.ctrlKey === true },
    metaKey: { value: modifiers.metaKey === true },
    shiftKey: { value: modifiers.shiftKey === true }
  });
  documentRef.dispatchEvent(event);
  return event as KeyboardEvent;
}

function createElement(
  documentRef: TestDocument,
  tagName: string,
  attributes: Record<string, string> = {},
  classes: string[] = [],
  parentElement: TestElement | null = null
): TestElement {
  return new TestElement(documentRef, tagName, attributes, classes, parentElement);
}

const adminPermissions: KeyboardShortcutPermissions = {
  canViewMarginDesk: true,
  canViewClosedHistory: true,
  canViewGuestTrancheHistory: false
};

const guestPermissions: KeyboardShortcutPermissions = {
  canViewMarginDesk: false,
  canViewClosedHistory: false,
  canViewGuestTrancheHistory: true
};

describe('keyboard shortcut target suppression', () => {
  it.each(['INPUT', 'TEXTAREA', 'SELECT'])('suppresses shortcuts from %s targets', (tagName) => {
    const documentRef = new TestDocument();
    const target = createElement(documentRef, tagName);
    expect(isEditableShortcutTarget(target)).toBe(true);
  });

  it('suppresses shortcuts from descendants of contenteditable regions', () => {
    const documentRef = new TestDocument();
    const editable = createElement(documentRef, 'DIV', { contenteditable: 'true' });
    const child = createElement(documentRef, 'SPAN', {}, [], editable);
    expect(isEditableShortcutTarget(child)).toBe(true);
  });

  it('suppresses shortcuts while an active dialog is open', () => {
    const documentRef = new TestDocument();
    documentRef.activeElement = createElement(documentRef, 'BODY');
    documentRef.dialogs = [createElement(documentRef, 'SECTION', { role: 'dialog' })];
    expect(isEditableShortcutTarget(documentRef)).toBe(true);
  });
});

describe('keyboard shortcut registration', () => {
  it('focuses the first visible search input for an unmodified slash', () => {
    const documentRef = new TestDocument();
    documentRef.activeElement = createElement(documentRef, 'BODY');
    const hiddenContainer = createElement(documentRef, 'SECTION', {}, ['hidden']);
    const hiddenSearch = createElement(documentRef, 'INPUT', { type: 'search' }, [], hiddenContainer);
    const visibleSearch = createElement(documentRef, 'INPUT', { type: 'search' });
    documentRef.searchInputs = [hiddenSearch, visibleSearch];

    const cleanup = registerKeyboardShortcuts({
      permissions: adminPermissions,
      onNavigate: () => undefined,
      document: documentRef as unknown as Document
    });
    const event = dispatchKey(documentRef, '/');

    expect(hiddenSearch.focusCount).toBe(0);
    expect(visibleSearch.focusCount).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    cleanup();
  });

  it('suppresses slash and desk switching while a modal is active', () => {
    const documentRef = new TestDocument();
    documentRef.activeElement = createElement(documentRef, 'BODY');
    documentRef.dialogs = [createElement(documentRef, 'DIV', { 'aria-modal': 'true' })];
    const search = createElement(documentRef, 'INPUT', { type: 'search' });
    documentRef.searchInputs = [search];
    const navigated: string[] = [];
    const cleanup = registerKeyboardShortcuts({
      permissions: adminPermissions,
      onNavigate: (view) => navigated.push(view),
      document: documentRef as unknown as Document
    });

    const slashEvent = dispatchKey(documentRef, '/');
    const deskEvent = dispatchKey(documentRef, '1', { altKey: true });

    expect(search.focusCount).toBe(0);
    expect(navigated).toEqual([]);
    expect(slashEvent.defaultPrevented).toBe(false);
    expect(deskEvent.defaultPrevented).toBe(false);
    cleanup();
  });

  it('switches only to the desk destinations allowed for the active role', () => {
    const guestDocument = new TestDocument();
    guestDocument.activeElement = createElement(guestDocument, 'BODY');
    const guestViews: string[] = [];
    const guestCleanup = registerKeyboardShortcuts({
      permissions: guestPermissions,
      onNavigate: (view) => guestViews.push(view),
      document: guestDocument as unknown as Document
    });

    dispatchKey(guestDocument, '1', { altKey: true });
    dispatchKey(guestDocument, '3', { altKey: true });
    expect(guestViews).toEqual(['GUEST_HISTORY']);
    guestCleanup();

    const adminDocument = new TestDocument();
    adminDocument.activeElement = createElement(adminDocument, 'BODY');
    const adminViews: string[] = [];
    const adminCleanup = registerKeyboardShortcuts({
      permissions: adminPermissions,
      onNavigate: (view) => adminViews.push(view),
      document: adminDocument as unknown as Document
    });

    dispatchKey(adminDocument, '1', { altKey: true });
    dispatchKey(adminDocument, '3', { altKey: true });
    expect(adminViews).toEqual(['COMBINED', 'CLOSED_HISTORY']);
    adminCleanup();
  });
});
