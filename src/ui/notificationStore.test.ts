import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addToast, dismissToast, subscribeToasts } from './notificationStore';

describe('app notification store', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('publishes typed notifications and removes them after the exit transition', () => {
    const snapshots: Array<Array<{ id: string; message: string; variant: string; isClosing: boolean }>> = [];
    const unsubscribe = subscribeToasts((items) => snapshots.push(items.map((item) => ({ ...item }))));

    addToast('Portfolio sync completed.', 'success');
    expect(vi.getTimerCount()).toBe(1);
    expect(snapshots.at(-1)).toEqual([
      expect.objectContaining({ message: 'Portfolio sync completed.', variant: 'success', isClosing: false })
    ]);

    const toast = snapshots.at(-1)![0];
    dismissToast(toast.id);
    expect(snapshots.at(-1)?.[0]).toMatchObject({ id: toast.id, isClosing: true });
    expect(vi.getTimerCount()).toBe(1);
    dismissToast(toast.id);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(180);
    expect(snapshots.at(-1)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    unsubscribe();
  });

  it('coalesces duplicate visible notifications and restarts the dismissal window', () => {
    const snapshots: Array<Array<{ id: string; message: string; variant: string; isClosing: boolean }>> = [];
    const unsubscribe = subscribeToasts((items) => snapshots.push(items.map((item) => ({ ...item }))));

    addToast('Freedom account data unavailable — saved portfolio data is being retained.', 'warning');
    const first = snapshots.at(-1)![0];
    vi.advanceTimersByTime(4_000);
    addToast('Freedom account data unavailable — saved portfolio data is being retained.', 'warning');

    expect(snapshots.at(-1)).toHaveLength(1);
    expect(snapshots.at(-1)?.[0]).toMatchObject({
      id: first.id,
      message: first.message,
      variant: 'warning',
      isClosing: false
    });
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(4_500);
    expect(snapshots.at(-1)?.[0]).toMatchObject({ id: first.id, isClosing: true });
    vi.advanceTimersByTime(180);
    expect(snapshots.at(-1)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribe();
  });

  it('restores a duplicate notification received during its exit transition', () => {
    const snapshots: Array<Array<{ id: string; message: string; variant: string; isClosing: boolean }>> = [];
    const unsubscribe = subscribeToasts((items) => snapshots.push(items.map((item) => ({ ...item }))));

    addToast('Broker refresh failed.', 'warning');
    const id = snapshots.at(-1)![0].id;
    dismissToast(id);
    expect(snapshots.at(-1)?.[0].isClosing).toBe(true);

    addToast('Broker refresh failed.', 'warning');
    expect(snapshots.at(-1)).toEqual([
      expect.objectContaining({ id, message: 'Broker refresh failed.', isClosing: false })
    ]);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(180);
    expect(snapshots.at(-1)?.[0].isClosing).toBe(false);
    vi.advanceTimersByTime(4_500);
    expect(snapshots.at(-1)?.[0].isClosing).toBe(true);
    vi.advanceTimersByTime(180);
    expect(snapshots.at(-1)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribe();
  });

  it('clears timers for notifications evicted by the visible toast limit', () => {
    const snapshots: Array<Array<{ id: string; message: string; variant: string; isClosing: boolean }>> = [];
    const unsubscribe = subscribeToasts((items) => snapshots.push(items.map((item) => ({ ...item }))));

    for (let index = 0; index < 5; index += 1) addToast(`Notification ${index}`);

    expect(snapshots.at(-1)).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(4);
    vi.advanceTimersByTime(4_500);
    expect(vi.getTimerCount()).toBe(4);
    vi.advanceTimersByTime(180);
    expect(snapshots.at(-1)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    unsubscribe();
  });

  it('automatically dismisses a notification after its display period', () => {
    const snapshots: number[] = [];
    const unsubscribe = subscribeToasts((items) => snapshots.push(items.length));

    addToast('Broker connection restored.', 'info');
    vi.advanceTimersByTime(4_500);
    expect(snapshots.at(-1)).toBe(1);
    vi.advanceTimersByTime(180);
    expect(snapshots.at(-1)).toBe(0);

    unsubscribe();
  });

  it('ignores blank messages and caps the visible message length', () => {
    const snapshots: Array<Array<{ id: string; message: string }>> = [];
    const unsubscribe = subscribeToasts((items) => snapshots.push(items));
    addToast('   ');
    expect(snapshots.at(-1)).toEqual([]);
    addToast('x'.repeat(250), 'warning');
    expect(snapshots.at(-1)?.[0].message).toHaveLength(180);
    const toast = snapshots.at(-1)![0];
    dismissToast(toast.id);
    vi.advanceTimersByTime(180);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribe();
  });
});
