import { useEffect, useState } from 'preact/hooks';

export interface SharedUiClockEnvironment {
  now: () => number;
  isVisible: () => boolean;
  setInterval: (callback: () => void, intervalMs: number) => number;
  clearInterval: (intervalId: number) => void;
  addVisibilityChangeListener: (listener: () => void) => void;
  removeVisibilityChangeListener: (listener: () => void) => void;
}

interface ClockBucket {
  subscribers: Set<(now: number) => void>;
  intervalId: number | null;
}

/** Create an injectable cadence registry for deterministic lifecycle tests. */
export function createSharedUiClockRegistry(environment: SharedUiClockEnvironment) {
  const buckets = new Map<number, ClockBucket>();
  let visibilityListenerAttached = false;

  const emit = (bucket: ClockBucket): void => {
    const now = environment.now();
    for (const subscriber of bucket.subscribers) subscriber(now);
  };

  const stop = (bucket: ClockBucket): void => {
    if (bucket.intervalId === null) return;
    environment.clearInterval(bucket.intervalId);
    bucket.intervalId = null;
  };

  const start = (intervalMs: number, bucket: ClockBucket): void => {
    if (bucket.subscribers.size === 0 || bucket.intervalId !== null || !environment.isVisible()) return;
    const tick = (): void => {
      if (!environment.isVisible()) {
        stop(bucket);
        return;
      }
      emit(bucket);
    };
    bucket.intervalId = environment.setInterval(tick, intervalMs);
  };

  const handleVisibilityChange = (): void => {
    if (!environment.isVisible()) {
      for (const bucket of buckets.values()) stop(bucket);
      return;
    }

    for (const [intervalMs, bucket] of buckets) {
      if (bucket.subscribers.size === 0) continue;
      emit(bucket);
      start(intervalMs, bucket);
    }
  };

  const subscribe = (intervalMs: number, listener: (now: number) => void): (() => void) => {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError('Shared UI clock cadence must be a positive finite number.');
    }

    let bucket = buckets.get(intervalMs);
    if (!bucket) {
      bucket = { subscribers: new Set(), intervalId: null };
      buckets.set(intervalMs, bucket);
    }

    const subscriber = (now: number): void => listener(now);
    bucket.subscribers.add(subscriber);

    if (!visibilityListenerAttached) {
      environment.addVisibilityChangeListener(handleVisibilityChange);
      visibilityListenerAttached = true;
    }
    start(intervalMs, bucket);

    return (): void => {
      if (!bucket.subscribers.delete(subscriber) || bucket.subscribers.size > 0) return;
      stop(bucket);
      buckets.delete(intervalMs);

      if (buckets.size === 0 && visibilityListenerAttached) {
        environment.removeVisibilityChangeListener(handleVisibilityChange);
        visibilityListenerAttached = false;
      }
    };
  };

  return { subscribe };
}

const sharedUiClockRegistry = createSharedUiClockRegistry({
  now: () => Date.now(),
  isVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  setInterval: (callback, intervalMs) => window.setInterval(callback, intervalMs),
  clearInterval: (intervalId) => window.clearInterval(intervalId),
  addVisibilityChangeListener: (listener) => {
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', listener);
  },
  removeVisibilityChangeListener: (listener) => {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', listener);
  }
});

/** A shared timestamp that advances only while at least one visible subscriber is mounted. */
export function useSharedUiClock(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    return sharedUiClockRegistry.subscribe(intervalMs, setNow);
  }, [intervalMs, enabled]);

  return now;
}
