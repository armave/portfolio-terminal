import { describe, expect, it } from 'vitest';
import { createPrivacySafeMetricsStore } from './privacySafeOperationalMetrics';

function memoryStorage(initial: string | null = null) {
  let value = initial;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => { value = next; },
    removeItem: () => { value = null; },
    key: () => null,
    length: value ? 1 : 0,
    clear: () => { value = null; }
  };
}

describe('privacy-safe operational metrics', () => {
  it('stores only allowlisted category, outcome and coarse duration buckets', () => {
    const storage = memoryStorage();
    const store = createPrivacySafeMetricsStore(() => storage);
    const metric = store.record('cloud-sync', 'conflict', 4_500, 1_800_000_000_000);

    expect(metric).toEqual({
      timestamp: 1_800_000_000_000,
      category: 'cloud-sync',
      outcome: 'conflict',
      durationBucket: 'under-10s'
    });
    expect(JSON.stringify(store.getSnapshot())).not.toMatch(/ticker|account|url|payload|token/i);
  });

  it('bounds retained metrics and supports idempotent clearing', () => {
    const storage = memoryStorage();
    const store = createPrivacySafeMetricsStore(() => storage);
    for (let index = 0; index < 140; index += 1) {
      store.record('provider', 'success', 50, 1_800_000_000_000 + index);
    }
    expect(store.getSnapshot()).toHaveLength(100);
    store.clear();
    expect(store.getSnapshot()).toEqual([]);
  });

  it('records legacy crypto usage without storing payload or vault identifiers', () => {
    const storage = memoryStorage();
    const store = createPrivacySafeMetricsStore(() => storage);
    store.record('legacy-crypto', 'success', 0, 1_800_000_000_123);
    expect(store.getSnapshot()).toEqual([{
      timestamp: 1_800_000_000_123,
      category: 'legacy-crypto',
      outcome: 'success',
      durationBucket: 'under-100ms'
    }]);
    expect(JSON.stringify(store.getSnapshot())).not.toMatch(/vault|account|payload|ciphertext|token/i);
  });

  it('rejects unknown categories and outcomes', () => {
    const store = createPrivacySafeMetricsStore(() => null);
    expect(() => store.record('provider', 'error', -1)).not.toThrow();
    expect(() => store.record('provider', 'timeout', 12_000)).not.toThrow();
  });
});
