import { describe, expect, it, vi } from 'vitest';
import {
  createSharedUiClockRegistry,
  type SharedUiClockEnvironment
} from './useSharedUiClock';

function createClockEnvironment() {
  let now = 1_000;
  let visible = true;
  let nextIntervalId = 0;
  const intervals = new Map<number, { callback: () => void; intervalMs: number }>();
  const visibilityListeners = new Set<() => void>();

  const environment: SharedUiClockEnvironment = {
    now: () => now,
    isVisible: () => visible,
    setInterval: vi.fn((callback: () => void, intervalMs: number): number => {
      const intervalId = ++nextIntervalId;
      intervals.set(intervalId, { callback, intervalMs });
      return intervalId;
    }),
    clearInterval: vi.fn((intervalId: number): void => {
      intervals.delete(intervalId);
    }),
    addVisibilityChangeListener: vi.fn((listener: () => void): void => {
      visibilityListeners.add(listener);
    }),
    removeVisibilityChangeListener: vi.fn((listener: () => void): void => {
      visibilityListeners.delete(listener);
    })
  };

  return {
    environment,
    intervals,
    visibilityListeners,
    setNow: (value: number): void => { now = value; },
    setVisible: (value: boolean): void => {
      visible = value;
      for (const listener of [...visibilityListeners]) listener();
    },
    fireIntervals: (): void => {
      for (const interval of [...intervals.values()]) interval.callback();
    }
  };
}

describe('shared visibility-aware UI clock', () => {
  it('shares one timer per cadence across subscribers', () => {
    const fixture = createClockEnvironment();
    const registry = createSharedUiClockRegistry(fixture.environment);
    const first = vi.fn();
    const second = vi.fn();
    const slower = vi.fn();

    const unsubscribeFirst = registry.subscribe(30_000, first);
    const unsubscribeSecond = registry.subscribe(30_000, second);
    const unsubscribeSlower = registry.subscribe(60_000, slower);

    expect(fixture.intervals.size).toBe(2);
    expect([...fixture.intervals.values()].map((interval) => interval.intervalMs).sort()).toEqual([30_000, 60_000]);
    expect(fixture.environment.setInterval).toHaveBeenCalledTimes(2);
    expect(fixture.environment.addVisibilityChangeListener).toHaveBeenCalledTimes(1);

    fixture.setNow(2_000);
    fixture.fireIntervals();

    expect(first).toHaveBeenCalledWith(2_000);
    expect(second).toHaveBeenCalledWith(2_000);
    expect(slower).toHaveBeenCalledWith(2_000);

    unsubscribeFirst();
    unsubscribeSecond();
    unsubscribeSlower();
  });

  it('pauses while hidden and emits an immediate current-time tick when visible again', () => {
    const fixture = createClockEnvironment();
    const registry = createSharedUiClockRegistry(fixture.environment);
    const listener = vi.fn();
    const unsubscribe = registry.subscribe(30_000, listener);

    expect(fixture.intervals.size).toBe(1);
    const queuedTick = [...fixture.intervals.values()][0].callback;
    fixture.setVisible(false);
    expect(fixture.intervals.size).toBe(0);

    fixture.setNow(20_000);
    queuedTick();
    fixture.fireIntervals();
    expect(listener).not.toHaveBeenCalled();

    fixture.setVisible(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(20_000);
    expect(fixture.intervals.size).toBe(1);
    expect([...fixture.intervals.values()][0]?.intervalMs).toBe(30_000);

    unsubscribe();
  });

  it('tears down cadence timers and the visibility listener after the last subscriber leaves', () => {
    const fixture = createClockEnvironment();
    const registry = createSharedUiClockRegistry(fixture.environment);
    const unsubscribeFirst = registry.subscribe(30_000, vi.fn());
    const unsubscribeSecond = registry.subscribe(30_000, vi.fn());
    const unsubscribeLast = registry.subscribe(60_000, vi.fn());

    unsubscribeFirst();
    expect(fixture.intervals.size).toBe(2);
    expect(fixture.visibilityListeners.size).toBe(1);

    unsubscribeSecond();
    expect(fixture.intervals.size).toBe(1);
    expect(fixture.visibilityListeners.size).toBe(1);

    unsubscribeLast();
    expect(fixture.intervals.size).toBe(0);
    expect(fixture.visibilityListeners.size).toBe(0);
    expect(fixture.environment.clearInterval).toHaveBeenCalledTimes(2);
    expect(fixture.environment.removeVisibilityChangeListener).toHaveBeenCalledTimes(1);
  });
});
