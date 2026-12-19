import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VNode } from 'preact';
import * as notificationStore from '../ui/notificationStore';
import { ToastViewport } from './ToastViewport';

afterEach(() => vi.restoreAllMocks());

describe('ToastViewport', () => {
  it('renders typed notifications with the correct live announcement semantics', () => {
    const viewport = ToastViewport({
      toasts: [
        { id: 'notice-1', message: 'Saved successfully.', variant: 'success', isClosing: false },
        { id: 'notice-2', message: 'Sync failed.', variant: 'error', isClosing: true }
      ]
    });
    const items = viewport.props.children as Array<{ props: Record<string, unknown> }>;

    expect(viewport.props.id).toBe('toastContainer');
    expect(viewport.props['aria-live']).toBe('polite');
    expect(viewport.props['aria-relevant']).toBe('additions text');
    expect(String(viewport.props.class)).toContain('top-[max(0.75rem,env(safe-area-inset-top))]');
    expect(String(viewport.props.class)).toContain('sm:top-[max(1rem,env(safe-area-inset-top))]');
    expect(items[0].props.role).toBe('status');
    expect(items[0].props['data-toast-variant']).toBe('success');
    expect(String(items[0].props.class)).toContain('border-emerald-800');
    expect(String(items[0].props.class)).toContain('items-start');
    expect(items[1].props.role).toBe('alert');
    expect(items[1].props['data-toast-variant']).toBe('error');
    expect(String(items[1].props.class)).toContain('opacity-0 translate-x-2');
  });

  it('exposes an accessible dismiss control that dismisses its notification', () => {
    const dismissSpy = vi.spyOn(notificationStore, 'dismissToast');
    const viewport = ToastViewport({
      toasts: [{ id: 'notice-dismiss', message: 'Needs attention.', variant: 'error', isClosing: false }]
    });
    const items = viewport.props.children as Array<{ props: Record<string, unknown> }>;
    const children = items[0].props.children as Array<string | VNode>;
    const dismissButton = children.find((child) =>
      typeof child === 'object' && child !== null && child.type === 'button'
    ) as VNode | undefined;
    const buttonProps = dismissButton?.props as Record<string, unknown> | undefined;

    expect(buttonProps?.type).toBe('button');
    expect(buttonProps?.['aria-label']).toBe('Dismiss notification');
    expect(String(buttonProps?.class)).toContain('min-h-11 min-w-11');
    expect(String(buttonProps?.class)).toContain('focus-visible:ring-2');
    const message = children.find((child) =>
      typeof child === 'object' && child !== null && child.type === 'span'
    ) as VNode | undefined;
    const messageProps = message?.props as Record<string, unknown> | undefined;
    expect(String(messageProps?.class)).toContain('[overflow-wrap:anywhere]');

    (buttonProps?.onClick as (() => void) | undefined)?.();
    expect(dismissSpy).toHaveBeenCalledWith('notice-dismiss');
  });

  it('keeps an empty viewport available without rendering placeholder notifications', () => {
    const viewport = ToastViewport({ toasts: [] });
    expect(viewport.props.id).toBe('toastContainer');
    expect(viewport.props.children).toEqual([]);
  });
});
