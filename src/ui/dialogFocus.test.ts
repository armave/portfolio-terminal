import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { acquireDialogScrollLock, focusElementWithoutScrolling, getDialogFocusableElements, isolateDialogBackground, isTopmostActiveDialog, registerActiveDialog, resolveDialogRestoreTarget, resolveDialogRestoreTargetOnClose, restoreScrollPositionImmediately, trapDialogTabKey } from './dialogFocus';

interface FocusableOptions {
  rendered?: boolean;
  hiddenAncestor?: boolean;
  tabIndex?: number;
}

interface FakeTreeElement {
  children: FakeTreeElement[];
  parentElement: FakeTreeElement | null;
  ownerDocument: { body: FakeTreeElement } | null;
  inert: boolean;
  attributes: Map<string, string>;
  appendChild(child: FakeTreeElement): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

function makeTreeElement(name: string): FakeTreeElement {
  const element = {
    name,
    children: [] as FakeTreeElement[],
    parentElement: null as FakeTreeElement | null,
    ownerDocument: null as { body: FakeTreeElement } | null,
    inert: false,
    attributes: new Map<string, string>(),
    appendChild(child: FakeTreeElement) {
      child.parentElement = this as unknown as FakeTreeElement;
      this.children.push(child);
    },
    getAttribute(attribute: string) {
      return this.attributes.get(attribute) ?? null;
    },
    setAttribute(attribute: string, value: string) {
      this.attributes.set(attribute, value);
    },
    removeAttribute(attribute: string) {
      this.attributes.delete(attribute);
    }
  } as FakeTreeElement;
  return element;
}

function connectTreeToBody(body: FakeTreeElement, root: FakeTreeElement): void {
  const document = { body };
  const visit = (element: FakeTreeElement) => {
    element.ownerDocument = document;
    element.children.forEach(visit);
  };
  visit(root);
  body.ownerDocument = document;
}

let focused: string[] = [];

function makeFocusable(name: string, options: FocusableOptions = {}): HTMLElement {
  const { rendered = true, hiddenAncestor = false, tabIndex = 0 } = options;
  return {
    name,
    tabIndex,
    focus: () => { focused.push(name); },
    getClientRects: () => rendered ? [{}] as unknown as DOMRectList : [],
    closest: () => hiddenAncestor ? ({} as Element) : null
  } as unknown as HTMLElement;
}

function makeDialog(items: HTMLElement[]) {
  return {
    querySelectorAll: () => items,
    contains: (target: Element | null) => items.includes(target as HTMLElement),
    focus: () => { focused.push('dialog'); }
  } as unknown as HTMLElement;
}

function makeEvent(shiftKey = false) {
  let prevented = false;
  return {
    event: {
      key: 'Tab',
      shiftKey,
      preventDefault: () => { prevented = true; }
    } as unknown as KeyboardEvent,
    wasPrevented: () => prevented
  };
}

describe('dialog focus management', () => {
  it('isolates the workspace in a layout effect before the modal can be painted', () => {
    const source = readFileSync(new URL('./dialogFocus.ts', import.meta.url), 'utf8');
    expect(source).toContain("import { useLayoutEffect, useRef } from 'preact/hooks';");
    expect(source).toContain('useLayoutEffect(() => {');
    expect(source).not.toContain("import { useEffect, useRef } from 'preact/hooks';");
  });

  it('gives keyboard ownership to the newest open dialog and restores the previous layer', () => {
    const firstDialog = {} as HTMLElement;
    const secondDialog = {} as HTMLElement;

    const releaseFirst = registerActiveDialog(firstDialog);
    expect(isTopmostActiveDialog(firstDialog)).toBe(true);

    const releaseSecond = registerActiveDialog(secondDialog);
    expect(isTopmostActiveDialog(secondDialog)).toBe(true);
    expect(isTopmostActiveDialog(firstDialog)).toBe(false);

    releaseSecond();
    expect(isTopmostActiveDialog(firstDialog)).toBe(true);
    expect(isTopmostActiveDialog(secondDialog)).toBe(false);

    releaseFirst();
    expect(isTopmostActiveDialog(firstDialog)).toBe(false);
  });

  it('makes dialog registration cleanup idempotent', () => {
    const dialog = {} as HTMLElement;
    const release = registerActiveDialog(dialog);

    release();
    release();

    expect(isTopmostActiveDialog(dialog)).toBe(false);
  });

  it('keeps an upper dialog active when a lower dialog is removed first', () => {
    const firstDialog = {} as HTMLElement;
    const secondDialog = {} as HTMLElement;
    const releaseFirst = registerActiveDialog(firstDialog);
    const releaseSecond = registerActiveDialog(secondDialog);

    releaseFirst();
    expect(isTopmostActiveDialog(secondDialog)).toBe(true);

    releaseSecond();
    expect(isTopmostActiveDialog(secondDialog)).toBe(false);
  });

  it('makes every background branch inert and restores its prior accessibility state', () => {
    const body = makeTreeElement('body');
    const appRoot = makeTreeElement('app-root');
    const workspace = makeTreeElement('workspace');
    const authOverlay = makeTreeElement('auth-overlay');
    const dialog = makeTreeElement('dialog');
    const unrelatedBodyWidget = makeTreeElement('widget-host');
    body.appendChild(appRoot);
    body.appendChild(unrelatedBodyWidget);
    appRoot.appendChild(workspace);
    appRoot.appendChild(authOverlay);
    authOverlay.appendChild(dialog);
    connectTreeToBody(body, appRoot);
    unrelatedBodyWidget.ownerDocument = { body };

    workspace.setAttribute('aria-hidden', 'false');
    const restore = isolateDialogBackground(dialog as unknown as HTMLElement);

    expect(workspace.inert).toBe(true);
    expect(workspace.getAttribute('aria-hidden')).toBe('true');
    expect(unrelatedBodyWidget.inert).toBe(true);
    expect(unrelatedBodyWidget.getAttribute('aria-hidden')).toBe('true');
    expect(dialog.inert).toBe(false);

    restore();

    expect(workspace.inert).toBe(false);
    expect(workspace.getAttribute('aria-hidden')).toBe('false');
    expect(unrelatedBodyWidget.inert).toBe(false);
    expect(unrelatedBodyWidget.getAttribute('aria-hidden')).toBeNull();
  });

  it('reference-counts shared background branches and restores them only after the last dialog closes', () => {
    const body = makeTreeElement('body');
    const appRoot = makeTreeElement('app-root');
    const workspace = makeTreeElement('workspace');
    const overlayOne = makeTreeElement('overlay-one');
    const overlayTwo = makeTreeElement('overlay-two');
    const dialogOne = makeTreeElement('dialog-one');
    const dialogTwo = makeTreeElement('dialog-two');
    body.appendChild(appRoot);
    appRoot.appendChild(workspace);
    appRoot.appendChild(overlayOne);
    appRoot.appendChild(overlayTwo);
    overlayOne.appendChild(dialogOne);
    overlayTwo.appendChild(dialogTwo);
    connectTreeToBody(body, appRoot);

    const restoreOne = isolateDialogBackground(dialogOne as unknown as HTMLElement);
    const restoreTwo = isolateDialogBackground(dialogTwo as unknown as HTMLElement);
    expect(workspace.inert).toBe(true);

    restoreOne();
    expect(workspace.inert).toBe(true);
    expect(overlayOne.inert).toBe(true);
    expect(overlayTwo.inert).toBe(false);

    restoreTwo();
    expect(workspace.inert).toBe(false);
    expect(overlayOne.inert).toBe(false);
  });

  it('focuses dialog controls without allowing the browser to scroll the page', () => {
    let options: FocusOptions | undefined;
    const element = {
      focus: (nextOptions?: FocusOptions) => { options = nextOptions; }
    } as HTMLElement;

    focusElementWithoutScrolling(element);
    expect(options).toEqual({ preventScroll: true });
    expect(() => focusElementWithoutScrolling(null)).not.toThrow();
  });

  it('restores the saved page offset immediately even when global scrolling is smooth', () => {
    const style = { scrollBehavior: 'smooth' } as CSSStyleDeclaration;
    let requestedPosition: [number, number] | null = null;

    restoreScrollPositionImmediately(
      { style },
      (x, y) => {
        expect(style.scrollBehavior).toBe('auto');
        requestedPosition = [x, y];
      },
      18,
      742
    );

    expect(requestedPosition).toEqual([18, 742]);
    expect(style.scrollBehavior).toBe('smooth');
  });

  it('restores the original scroll behavior even if the browser scroll call throws', () => {
    const style = { scrollBehavior: 'smooth' } as CSSStyleDeclaration;

    expect(() => restoreScrollPositionImmediately(
      { style },
      () => { throw new Error('scroll failed'); },
      0,
      0
    )).toThrow('scroll failed');
    expect(style.scrollBehavior).toBe('smooth');
  });

  it('prefers a connected invoking control when restoring focus', () => {
    const trigger = { isConnected: true } as HTMLElement;
    const previouslyFocused = { isConnected: true } as HTMLElement;
    expect(resolveDialogRestoreTarget(trigger, previouslyFocused)).toBe(trigger);
  });

  it('uses the current connected trigger if the original trigger is replaced while the dialog is open', () => {
    const originalTrigger = { isConnected: false } as HTMLElement;
    const currentTrigger = { isConnected: true } as HTMLElement;
    const restoreFocusRef = { current: currentTrigger };

    expect(resolveDialogRestoreTargetOnClose(restoreFocusRef, originalTrigger)).toBe(currentTrigger);
  });

  it('falls back to the previously active element when the trigger is unavailable', () => {
    const previouslyFocused = { isConnected: true } as HTMLElement;
    const disconnectedTrigger = { isConnected: false } as HTMLElement;
    expect(resolveDialogRestoreTarget(null, previouslyFocused)).toBe(previouslyFocused);
    expect(resolveDialogRestoreTarget(disconnectedTrigger, previouslyFocused)).toBe(previouslyFocused);
  });

  it('excludes hidden, inert, aria-hidden, visually unrendered, and negative-tabindex elements', () => {
    const visible = makeFocusable('visible');
    const hiddenAncestor = makeFocusable('hidden-ancestor', { hiddenAncestor: true });
    const unrendered = makeFocusable('unrendered', { rendered: false });
    const negative = makeFocusable('negative', { tabIndex: -1 });
    const dialog = {
      querySelectorAll: () => [visible, hiddenAncestor, unrendered, negative]
    } as unknown as HTMLElement;

    expect(getDialogFocusableElements(dialog)).toEqual([visible]);
  });

  it('uses a selector that excludes disabled and hidden input controls', () => {
    const visible = makeFocusable('visible');
    let selector = '';
    const dialog = {
      querySelectorAll: (value: string) => {
        selector = value;
        return [visible];
      }
    } as unknown as HTMLElement;

    expect(getDialogFocusableElements(dialog)).toEqual([visible]);
    expect(selector).toContain('button:not(:disabled)');
    expect(selector).toContain('input:not(:disabled):not([type="hidden"])');
    expect(selector).toContain('select:not(:disabled)');
    expect(selector).toContain('textarea:not(:disabled)');
  });

  it('wraps forward Tab from the last focusable element to the first', () => {
    focused = [];
    const first = makeFocusable('first');
    const last = makeFocusable('last');
    const dialog = makeDialog([first, last]);
    const { event, wasPrevented } = makeEvent();

    expect(trapDialogTabKey(event, dialog, last)).toBe(true);
    expect(wasPrevented()).toBe(true);
    expect(focused).toEqual(['first']);
  });

  it('wraps reverse Tab from the first focusable element to the last', () => {
    focused = [];
    const first = makeFocusable('first');
    const last = makeFocusable('last');
    const dialog = makeDialog([first, last]);
    const { event, wasPrevented } = makeEvent(true);

    expect(trapDialogTabKey(event, dialog, first)).toBe(true);
    expect(wasPrevented()).toBe(true);
    expect(focused).toEqual(['last']);
  });

  it('pulls focus back inside when it has moved outside the dialog', () => {
    focused = [];
    const first = makeFocusable('first');
    const last = makeFocusable('last');
    const dialog = makeDialog([first, last]);
    const outside = makeFocusable('outside');
    const { event, wasPrevented } = makeEvent(true);

    expect(trapDialogTabKey(event, dialog, outside)).toBe(true);
    expect(wasPrevented()).toBe(true);
    expect(focused).toEqual(['last']);
  });

  it('keeps focus on the dialog when no focusable controls exist', () => {
    focused = [];
    const dialog = makeDialog([]);
    const { event, wasPrevented } = makeEvent();

    expect(trapDialogTabKey(event, dialog, null)).toBe(true);
    expect(wasPrevented()).toBe(true);
    expect(focused).toEqual(['dialog']);
  });

  it('does not intercept other keys or Tab movement within the focusable range', () => {
    focused = [];
    const first = makeFocusable('first');
    const middle = makeFocusable('middle');
    const last = makeFocusable('last');
    const dialog = makeDialog([first, middle, last]);
    const { event: tabEvent, wasPrevented: wasTabPrevented } = makeEvent();

    expect(trapDialogTabKey(tabEvent, dialog, middle)).toBe(false);
    expect(wasTabPrevented()).toBe(false);
    expect(trapDialogTabKey({ key: 'Escape', shiftKey: false, preventDefault: () => undefined }, dialog, middle)).toBe(false);
    expect(focused).toEqual([]);
  });

  it('keeps the page locked until the last dialog releases its scroll lock', () => {
    const bodyStyle = {
      overflow: 'auto',
      position: 'relative',
      top: '12px',
      left: '4px',
      right: 'auto',
      width: '90%'
    };
    const documentStyle = { overflow: 'visible', scrollBehavior: 'smooth' };
    const scrollCalls: Array<[number, number]> = [];
    const ownerDocument = {
      body: { style: bodyStyle },
      documentElement: { style: documentStyle },
      defaultView: {
        scrollX: 18,
        scrollY: 742,
        scrollTo: (x: number, y: number) => { scrollCalls.push([x, y]); }
      }
    } as unknown as Document;

    const releaseLowerDialog = acquireDialogScrollLock(ownerDocument);
    const releaseUpperDialog = acquireDialogScrollLock(ownerDocument);

    expect(bodyStyle).toMatchObject({
      overflow: 'hidden',
      position: 'fixed',
      top: '-742px',
      left: '-18px',
      right: '0',
      width: '100%'
    });
    expect(documentStyle.overflow).toBe('hidden');

    // The lower modal may unmount while the upper modal is still active.
    releaseLowerDialog();
    expect(bodyStyle.overflow).toBe('hidden');
    expect(bodyStyle.position).toBe('fixed');
    expect(documentStyle.overflow).toBe('hidden');
    expect(scrollCalls).toEqual([]);

    // Cleanup must be idempotent and must not release the upper modal's lock.
    releaseLowerDialog();
    expect(bodyStyle.overflow).toBe('hidden');

    releaseUpperDialog();
    expect(bodyStyle).toEqual({
      overflow: 'auto',
      position: 'relative',
      top: '12px',
      left: '4px',
      right: 'auto',
      width: '90%'
    });
    expect(documentStyle.overflow).toBe('visible');
    expect(documentStyle.scrollBehavior).toBe('smooth');
    expect(scrollCalls).toEqual([[18, 742]]);
  });

  it('restores the page only after the final dialog closes when cleanup happens top-first', () => {
    const bodyStyle = { overflow: 'scroll', position: 'static', top: '', left: '', right: '', width: '' };
    const documentStyle = { overflow: 'auto', scrollBehavior: 'smooth' };
    const scrollCalls: Array<[number, number]> = [];
    const ownerDocument = {
      body: { style: bodyStyle },
      documentElement: { style: documentStyle },
      defaultView: {
        scrollX: 0,
        scrollY: 320,
        scrollTo: (x: number, y: number) => { scrollCalls.push([x, y]); }
      }
    } as unknown as Document;

    const releaseLowerDialog = acquireDialogScrollLock(ownerDocument);
    const releaseUpperDialog = acquireDialogScrollLock(ownerDocument);
    releaseUpperDialog();

    expect(bodyStyle.overflow).toBe('hidden');
    expect(documentStyle.overflow).toBe('hidden');
    expect(scrollCalls).toEqual([]);

    releaseLowerDialog();
    expect(bodyStyle.overflow).toBe('scroll');
    expect(bodyStyle.position).toBe('static');
    expect(documentStyle.overflow).toBe('auto');
    expect(scrollCalls).toEqual([[0, 320]]);
  });

});
